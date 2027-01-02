# Design System — wmux

> SSOT for all visual/UI decisions. Read this before making any visual change.
> Token *values* live in `src/renderer/themes.ts` (`UI_THEME_TOKENS`,
> `THEME_STYLES`) and are generated into `src/renderer/styles/globals.css`
> (locked by `themeParity.test.ts` and `themeStyles.test.ts`); this file
> defines the roles, rules and layout contracts those tokens serve.
> Current contracts verified against the working tree on 2026-10-03.
> The sections before the Decisions Log are the current contract. Dated
> sections after it keep history; where they disagree with the contract
> (a colour name, a width, an overlay), the contract wins.
> Adapted token values and style recipes carry their source attribution in
> the code headers and in `THIRD_PARTY_NOTICES`.

## Product Context

- **What this is:** a terminal multiplexer for AI coders on Windows, macOS and
  Linux. It runs many terminal-based coding agents (Claude Code, Codex, …) in
  parallel, with an orchestrator brain, channels, schedules, remote pairing
  and reboot-surviving supervision.
- **Who it's for:** developers running fleets of CLI agents who need to steer,
  supervise and inspect them without losing raw-terminal ground truth.
- **Identity (owner, 2026-07-11):** **terminal-first.** Real terminals are the
  protagonist; chrome recedes and frames them. wmux is not a chat-first or a
  dashboard-first app — Fleet, Schedules and Remote are pages you visit and
  leave, and the terminals are where you come back to.

## Design Thesis

**"A quiet frame around live terminals."** The window is a dark (or paper)
frame holding one rounded sheet. Inside, surfaces are told apart by tone,
not by lines; each element draws at most one boundary; colour appears only
where it carries state. A theme changes the face, the hue and a handful of
shape knobs — never the layout or the grammar.

## Themes and token roles

Five built-in looks ship (owner decision 2026-10-03). **Tint is the default**
for a session that never chose a theme; a saved choice is always kept.

**Theme mode** (owner-approved 2026-11-30): Light, Dark or System, with one
light theme and one dark theme. Light and Dark always show their theme;
System shows the one that matches the OS appearance and switches live when
the OS flips, terminal colours included. A session saved before modes keeps
its theme as the fixed mode of that theme's polarity, so nobody's look
changes on upgrade; a fresh session is Dark on Tint with Paper as the light
theme. In System mode the app never forces its appearance (it needs the OS
one), so the window material follows the OS, which is the shown theme's
polarity.

| Theme | Polarity | Accent | UI face | Chip radius | Selection | Active tab | Glass |
|---|---|---|---|---|---|---|---|
| Tint | dark, faint violet | `#9B8CFF` | Geist | 7px | fill (text 9%) | fill | yes |
| Zinc | dark, neutral | `#FAFAFA` | Geist | 6px | fill + 1px ring | fill | yes |
| Graphite | dark, cool | `#4C8DFF` | IBM Plex Sans | full round | fill (`#1B2433`) | fill + 2px accent underline | yes |
| Paper | light | `#5B5BD6` | Figtree | 7px | fill (`#E4E4EA`) | fill | yes |
| Amber Line | dark, warm | `#E8A33D` | Geist | 6px | 2px accent left bar | fill + 2px accent underline | yes |

Two neutral themes ship beside them, Mono and Mono Light (zero-saturation
greys, one blue accent). The other themes (Amber, Catppuccin, Stars &
Stripes, Red Dynasty, Nightowl, Gruvbox Dark Hard, Void, Monochrome, Hinomaru,
Taegeuk) and
Custom stay selectable with their own colours and take the `:root` knob
defaults; the frame, sheet, type, dialog and icon rules below apply to every
theme.
Geist, IBM Plex Sans and Figtree are bundled (`src/renderer/assets/fonts`,
SIL OFL 1.1, listed in `THIRD_PARTY_NOTICES`) so a look never falls back to
another face. Pretendard is bundled too, Hangul only (a subset renamed
`wmux Hangul`, as its Reserved Font Name requires), after each look's Latin
face so Korean text keeps the look's size and weight.

**Colour tokens** (one set per theme, `UI_THEME_TOKENS`):

| Token | CSS | Role |
|---|---|---|
| `bgBase` | `--bg-base` | the sheet: panes, pages |
| `bgMantle` | `--bg-mantle` | the sidebar column inside the sheet |
| `bgSurface` | `--bg-surface` | the look's fill for raised controls |
| `textMain` / `textSub` / `textMuted` | `--text-main` / `--text-sub` / `--text-muted` | titles and body · secondary lines · metadata, idle, disabled |
| `accent` | `--accent` (`--accent-cursor`, `--accent-blue`) | selection marks, focus, links, the running column |
| `success` / `danger` / `warning` | `--accent-green` / `--accent-red` / `--accent-yellow` | done, added lines · errors, removed lines · caution |
| `ATTENTION_COLORS` (fill / text / ink) | `--attention` / `--attention-text` / `--attention-ink` | needs you, everywhere: the attention orange, tuned per look |

**Fill ladder** (theme-independent, `globals.css`): fills, hovers, selection
and hairlines are the theme's text colour mixed into transparent, so every
theme (and a custom one) gets the same grammar.

| Token | Dark | Light | Used for |
|---|---|---|---|
| `--stroke` | text 5% | text 5% | structural hairlines and seams |
| `--line` / `--line-strong` | 10% / 20% | same | control hairlines / focused control hairlines |
| `--hover-fill` | 5% | 5% | hover on rows, rail items, icon buttons |
| `--selection-subtle` | 8% | 5% | Fleet cards at rest, header bands |
| `--selection` | 10% | 6% | the selected row, tab, rail item, chip |
| `--selection-hover` / `-emphasis` | 15% / 20% | 10% / 14% | hovered chip / pressed or active icon button; muted text on the hover fill draws as `--text-subtle`, on the emphasis fill as `--text-sub` |

**Style knobs** (`THEME_STYLES` → CSS variables on the theme's block; a knob
left unset emits nothing and the `:root` default applies): `--font-ui`,
`--chip-radius`, `--selection` and `--select-ring` (fill, fill + ring, or
left bar), `--group-case` / `--group-track` (sidebar group labels),
`--tab-underline` (0 or 2px), `--theme-glass`, `--stroke`, `--primary-fill`
/ `--primary-ink` (the solid primary button), `--title-weight`, `--frame-bg`
and `--sheet-edge`. A new knob is added to `ThemeStyle`, emitted by
`themeStyleCssVars`, and read by exactly one CSS rule per consumer.

**Terminal content owns its palette.** Each look has its own opaque
terminal palette (`BUILTIN_XTERM_PALETTE`); diffs are green and errors red
in the terminal whatever the chrome accent. A theme that borrows another
theme's palette with a visibly different background (Stars & Stripes, Red
Dynasty, Nightowl) keeps its ANSI
colours but puts the terminal on its own `--bg-base`, so the terminal never
reads as a second, differently tinted panel.

## Window: frame and sheet

```
┌ frame ─ titlebar 40px ───────────────────────────────────────────────┐
│ [lights][wmux      ◧]            (drag region)          [vitals][tree]│
├──┬───────────────────────────────────────────────────────────────────┤
│  │╭ sheet ────────────────────────────────────────────────────────╮ │
│r │ sidebar   │ pane tab strip                                      │ │
│a │ 264px     ├─────────────────────────────────────────────────────┤ │
│i │ (mantle)  │  terminal grid (THE HERO)                           │ │
│l │           │                                                     │ │
│48│           │  [agent bar — overlay, on approach]                 │ │
│  │╰───────────────────────────────────────────────────────────────────┤
└──┴── sheet flush with round window corners (8px in square ones) ─────┘
```

- **Frame:** the titlebar row and the 48px rail, painted `--frame-bg` — a
  step darker than the sheet in the dark looks, a soft grey in Paper. Where
  the window has rounded corners — macOS, and Windows 11 (build 22000 and
  later) — the sheet has no margin: it meets the window's edges, its own
  rounded corners kept. Square-cornered windows — Windows 10, Linux, and a
  Windows build that could not be read — keep an 8px margin
  (`--sheet-inset`) on the sides away from the rail and the bottom, so no
  frame notch shows in a square window corner. `data-window-corners` on
  `<html>` carries the decision (`shared/windowCorners.ts`).
- **Sheet:** one rounded panel (`--sheet-radius` 12px) flush under the
  titlebar, holding the sidebar and the panes (and the file tree column
  when it is shown). Nothing docks opposite the sidebar (the Bots page's
  right split — a worker's terminal or a thread beside the chat — is part of
  that page's body, not a dock). It is set
  off by a 1px `--sheet-edge` hairline and a faint `--sheet-shadow`, nothing
  else. Inside, the sidebar keeps its mantle tone; the pane column rounds
  off where it meets the sidebar (`--sheet-radius` on its two inner
  corners) with a 1px `--sheet-edge` hairline along the curve, and that
  line is the one seam. With the sidebar hidden the pane column drops both,
  leaving the sheet's own edge as the only boundary.
- **Native fullscreen** (any platform): the sheet drops its margins and
  radius. The rail stays.
- **Maximized on Windows** (whose maximized windows have square corners): the
  sheet drops its margins and the corners on the screen's edges are square.
  The one corner beside the rail and the titlebar meets the frame, not the
  screen, so it keeps `--sheet-radius`, with the hairline and the faint
  shadow along the top and the rail side, as in a windowed window (mirrored
  when the sidebar is docked right). Every rail page and the Workspaces page
  show the same corner: the sheet clips them all.
- **Terminal geometry is untouched** by the frame: margin changes, a sidebar
  collapse, maximize and fullscreen each refit the terminals once, never per
  frame.
- **Window glass (macOS and Windows 11, on every theme that stays legible, `--theme-glass: 1`):**
  on macOS the window gets the `sidebar` vibrancy material behind a
  transparent background; on Windows 11 22H2 and later (build 22621+) it gets
  the acrylic backdrop the same way. The
  renderer sets the app's appearance from the theme (a dark theme, the dark
  material; a light theme, the light one — app-wide, so native menus and the
  in-app browser's `prefers-color-scheme` follow the theme), and `data-glass`
  on `<html>` is set once the two agree. The frame then paints
  `--glass-frame` of `--frame-bg` over the material and the sheet adds
  `--glass-sheet` of the mantle under the sidebar; the panes and every
  terminal stay opaque, so the hero never changes with the wallpaper. The
  sheet's edge is then an ink of the text colour (10%), not the opaque
  `--sheet-edge`: over a translucent frame an opaque hairline reads lighter
  than the frame on a dark or tinted backdrop and vanishes on a light one,
  while the ink keeps the same step over any backdrop. The
  user picks Off, Soft (default) or Clear in Settings › Appearance ›
  Interface. Both platforms derive the numbers at runtime from each theme's
  tokens (`utils/glassCoverage.ts`), because the text must stay legible over
  whatever is behind the window; `globals.css` holds no fixed coverage. The
  frame and the sidebar are composited
  over the worst backdrop (pure white behind a dark theme, pure black behind
  a light one), modelling the material as fully see-through: real acrylic
  and vibrancy blur and tint, so this is a conservative bound, not a
  measurement. macOS is the exception: both `sidebar` materials were
  measured (#3283, macOS 26.4, built-in display, Reduce Transparency off)
  with a solid window right behind them. The dark one shows #525657 over
  white and #26292A over black (about 17.5% of the backdrop through), the
  light one #E2E4E5 and #C9CBCD (about 10%), and over any colour the dark
  material stays at or under #59575A in every channel and the light one at
  or over #C2CACB. A theme on macOS is judged over mid-grey #808080 instead,
  well past both, a margin for other displays and versions rather than a
  guarantee. Glass only shows once the app's appearance matches the theme,
  so a theme never sits on the other material. The
  frame coverage rises in 1% steps from the level's floor, the fixed
  numbers each platform shipped with before (Windows: dark 30% Soft / 12%
  Clear, light 55% / 35%, the sheet 6% / 5% dark, 10% / 8% light; macOS:
  dark 25% / 10%, light 10% / 0%, the sheet 6% / 5% dark, 4% / 3% light,
  and Stars & Stripes, Red Dynasty and Catppuccin 55% / 35% with a 20% /
  12% sheet so their colour survives the grey material) to the smallest
  value where `--text-main`, `--text-sub2` and
  `--text-sub` keep 4.5:1 and `--text-subtle` and `--text-muted` 3:1 against
  both the frame and the sidebar. The
  range stops at 90% (`GLASS_MAX_COVERAGE`), above which the glass no longer
  reads as glass: a theme where any of the five tiers still misses its floor
  at 90% is opaque as if glass were Off (on Windows also material none and a
  solid caption strip; macOS keeps its vibrancy under the opaque page, and
  the app's appearance goes back to the system's), while the setting keeps
  the user's level, stays
  changeable and says in its description why the theme is opaque. Glass
  draws a theme's own text tiers and row fills on both platforms, exactly as
  macOS does: no platform rule restates a text colour, and Windows has no
  glass-only lift. Nothing is pinned per theme beyond the macOS hued floor,
  so a token change moves a theme in or out of glass on its own. Where the legibility minimum sits above both floors, Soft and Clear
  get the same frame coverage. The level the window last showed is saved
  (`windowGlassEffective`, beside the user's level), so main starts a theme
  that blocks glass opaque instead of showing acrylic until the renderer
  loads. On
  Windows the level switches the material at
  runtime: Off sets the material to none, the opaque frame background and
  a solid `titleBarOverlay` strip; Soft or Clear sets acrylic, a transparent
  background and a transparent strip (a solid one would sit as a band behind
  the caption buttons). Mica is not offered: it reads almost opaque. Windows
  10, Windows 11 before 22H2 and Linux are opaque; on those Windows builds
  the setting reads Off, disabled, with the reason. The page fades through
  `color-mix(… 0%, transparent)`, never the `transparent` keyword (which
  interpolates through black). `data-glass` carries the material's
  appearance (`dark` or `light`), which is how the light tuning applies to
  any light theme, custom ones included. With glass Off the app returns to
  the system appearance, and glass is only installed once the saved theme
  and level are loaded, so a launch never flips the appearance twice.
- `BrowserWindow.backgroundColor` and the page's pre-theme paint follow the
  saved theme's polarity, and the opaque Windows window is shown once it has
  painted, so the first frame is never the system's blank colour or the
  other polarity; no native menu bar is visible
  (`autoHideMenuBar`; accelerators keep working).

## Titlebar

40px (`TITLEBAR_HEIGHT`, shared with main's `titleBarOverlay`). The whole
bar is a drag region; each interactive child opts out with `no-drag`.

- **Left:** a segment tinted `--bg-mantle` and width-matched to the rail
  and sidebar below it, so the top-left reads as one panel: on macOS an 80px
  reserve for the traffic lights (centred in the 40px row, dropped in native
  fullscreen), then, left to right, the `wmux` wordmark and the **sidebar
  toggle** (on Windows and Linux the wordmark is at the far left). The
  wordmark starts `BRAND_INSET` (12px) past the reserve whether the sidebar
  is open or collapsed, so the brand never moves when the sidebar toggles.
  The toggle sits right after the wordmark, 8px from it, whether the
  sidebar is open or collapsed (collapsed, the segment takes their width
  instead of the rail's 48px; the look paints it transparent). It is a 28px square with a 16px panel icon (the
  bar drawn on the sidebar's side), the left-hand pair of the file tree
  toggle at the bar's other end. **Both titlebar panel toggles are bare icons:** no
  fill at rest and none when on — the icon and `aria-pressed` /
  `aria-expanded` carry the state —
  only the `--hover-fill` on hover and the focus ring. The sidebar toggle's
  name stays "Show sidebar" with the state in `aria-pressed`; the tooltip
  names the action and Ctrl+Shift+B.
- **No New workspace in the titlebar, ever.** The sidebar's `Workspaces N +`
  header carries it while the sidebar is open, and the rail's own `+` while
  it is collapsed, docked left or right.
- **Page title: one home at a time.** While the sidebar is open the
  highlighted row already names the workspace, so the titlebar shows
  neither the workspace's name, its task link nor its branch. With the
  sidebar collapsed they return right of the segment: the name, the task
  link and the branch (the shortcut to Git). On a rail page (Bots, Git,
  Fleet, Schedules, Remote, Plugins) the title is the page's name, with no branch,
  whatever the sidebar does. Settings follows the Workspaces rule.
- **Centre: the drag region.** Nothing sits between the left segment and the
  right cluster; the whole gap drags the window. The command palette has no
  titlebar entry: ⌘K (Ctrl+K on Windows and Linux) opens it, and the rail's
  More menu lists it so it stays discoverable.
- **Right:** Fleet vitals as an appearing chip (`N running`; only when
  nonzero, and dropped while Fleet is the page) — no Needs you count, which
  is the rail's Fleet badge (see Attention renditions) — the account usage when
  it matters. The file tree toggle is not here: it is the agent bar's Files
  button (see File tree column). There is no room or bot panel toggle: bot
  conversations live on the Bots page.
  Settings is not here: it lives in the rail's More menu (and ⌘,).
- **Windows:** the native window controls sit at the right edge in the
  `titleBarOverlay` strip, drawn in the colour the frame actually paints
  (`overlayColors()`, one helper for every sender); the titlebar icons
  sit left of them inside the area the titlebar already reserves. Nothing
  anchored to the window's right edge starts above the titlebar: the OS
  draws that strip over any z-index, so the notification drawer hangs from
  `TITLEBAR_HEIGHT` on every platform.
- **Linux:** the native window frame stays, with its own title bar and
  controls above the 40px titlebar (a frameless window would lose drag and
  resize with nothing to replace them).
- The bottom divider, when drawn, is an inset hairline so the 40px content
  box stays exact.

## Rail and pages

The 48px icon rail on the frame is a **page switcher**. One `appRoute` in
the UI store owns the current page; every entry point — shortcuts, palette
commands, sidebar links, toast and notification jumps, schedule deep links —
navigates through it.

- **Pages, in order:** Workspaces (home: the sidebar and the panes)
  · Bots · Fleet · Schedules · Remote · Git · Plugins. Bots is listed only while the
  bots are on (Settings › Bots); off, its shortcut and palette command open
  Settings › Bots instead. Connectors have no rail item of their own: they
  are a row on the Plugins page, and the `connectors` route (deep links,
  commands) opens Plugins with that row selected — one redirect in the route
  layer, not a second page. A UI plugin's rail page (any whose trust is not
  denied) follows the built-in ones under a short `--line` hairline, with the
  glyph its catalog entry names (a package for a bundle the catalog did not
  install, even one placed by hand under a catalog id). Settings is a page too,
  opened from the rail's More menu or ⌘,.
- **The rail's foot** holds one `⋯` **More** button (named "More",
  `aria-haspopup="menu"`). Its menu, beside the rail and level with the
  button: Command palette (with ⌘K), Settings (with ⌘,), Keyboard shortcuts
  (Settings › Shortcuts),
  Check for updates (opens Settings › General, where the check reports, and
  starts it), then the version line as muted text. It is the pane actions
  menu's body (arrows, Enter, Escape, focus back on the button). The sidebar
  toggle is in the titlebar, so the foot carries no chevron.
- **Rail item:** a 19px icon on a 40px square. The current page is a soft
  `--selection` square (plus the look's `--select-ring`) marked
  `aria-current="page"`; hover is
  `--hover-fill`; Bots', Fleet's and Remote's needs-you counts are small
  number badges on the icon's corner. Every button is named, and the arrow keys move between
  them.
- **A page fills the whole sheet** (every rail page and Settings; with no
  dock there is nothing to leave in view beside it). The
  Workspaces page stays mounted at full size and **inert** under every page, so no terminal is resized or unmounted
  and PTYs, scrollback, the WebGL atlas and IME state survive the round trip.
  Showing a page drops focus left in the panes, and the focus self-heal runs
  only on Workspaces, so keys typed on a page never reach a hidden PTY.
  Coming back hands input focus to the active pane. A jump to a pane (Fleet,
  notifications, toasts, schedules) or a workspace switch returns to
  Workspaces.
- **Collapsing the sidebar** hides only the in-sheet sidebar; the rail stays
  (also in fullscreen) and carries the workspace list as its compact form,
  so the collapsed sidebar and the rail are one column. A toggle eases the
  sidebar's width over 190ms (ease-out; instant under
  `prefers-reduced-motion`); the titlebar segment does not animate. Terminal fits
  are held for the whole transition and released on the column's own
  `width` `transitionend` (or a fallback timer), so each pane's PTY is
  resized exactly once per toggle. Dragging the sidebar's edge never
  animates.
- The command palette and the notification panel float over any page
  without navigating. The web mirror keeps its own sidebar.
- **Inbox (the notification panel, 2026-12-09).** Ctrl+I, its tooltip and
  its palette command call it Inbox. It lists live to-dos beside
  notifications: a bot's open questions, plans, proposals, approvals and
  requests, an access request (people a bot did not let ask it), A2A
  tasks waiting on input (not one another host sent, not
  a channel mention), and a failing required check on a pane's pull
  request. Pending security notices stay pinned on top, then:
  - **Needs you:** the to-dos. They are answered where they wait, never
    read, archived or picked here. One opened and since answered stays,
    muted, as "No longer needs you." until the panel closes.
  - **Everything else:** notifications and bot news (a routine that could
    not start, a look around suggestion, a work item that waits or went
    stale). Unread first, then read, newest first; a row keeps its group
    for the visit.
  - Each group has a `ui-note` heading; Everything else is named only
    under Needs you. A bot row reads `<bot> · <kind>` over its words; a
    question a work item waits on adds one 11px muted line `#n <title>`;
    a work item's row adds why it is news ("Waiting · <what it waits on>"
    or "No change in N days").
    Outside text (a guest-started card, a look's suggestion) is plain
    text, never a link, with a muted `outside` after the headline. No
    colour beyond the unread dot.
  - **Failing required check:** a to-do, one per PR head, while the
    pull request status setting is on: `<workspace> · CI failing` over
    `#<n> · <check>, <check>` (the check names as one plain line), a
    warning icon, and Go to pane and Open pull request as ghost buttons
    under the row; Enter goes to the pane. It leaves when the checks go
    green, the PR closes or no pane shows it. No colour; the icon is muted.
    Past the fix-cycle cap (Settings › Git safety "Fix cycles before
    asking you") the body line reads `#<n> · Failing pushes in a row:
    <count> · the agent is no longer nudged · <check>, <check>` (the pause
    first, so the one clamped line keeps it), and Resume nudges and Dismiss join the
    ghost buttons (Resume nudges' tooltip says it nudges once only about a
    failing push wmux saw this session, else it just restarts the count).
    That to-do stays until one of them is used, even with no pane showing
    the PR, and even after that PR merges or closes (its checks going green
    ends it): then Go to pane is not shown, and Enter opens the pull
    request. Still no colour.
    A PR a task's report named that main graded red after the report
    (done means green) is the same to-do with no pane: `<task title> ·
    CI failing` over `#<n> · <check>, <check>`, with Open pull request and
    Dismiss. It leaves on Dismiss, when a later grade of that PR is not
    red, or when a pane shows that PR not red, on another head, merged or
    closed; a pane's own to-do of the PR stands for it. No fix cycle is
    counted for it, and it is not kept across a restart (the task's row
    keeps the grade).
  - **Approvals:** a Claude plan dialog and a browser help request are
    Needs you to-dos: `<workspace> · <agent> · Plan` or `<workspace> ·
    Browser help` over one plain line (the plan's title or the dialog's
    question, else "Plan ready for review"; the request's words), a muted
    icon, no countdown, no colour.
    Enter opens Fleet › Approvals on that item; nothing is answered in the
    Inbox. While a plan to-do lists a pane, that pane's newest Needs-you
    notification row is hidden (the bell still counts it while unread).
    MCP permission prompts and A2A run requests are not listed: their
    modal dialog is already on screen over the panel.
  - **Terminal prompt:** a local pane whose agent waits on a terminal
    prompt (a permission or "Do you want to proceed?" dialog, an
    AskUserQuestion, a PreToolUse gate) is a Needs you to-do:
    `<workspace> · <agent> · Prompt` over the fixed line "Waiting on you in
    its terminal.", a muted terminal icon, no countdown, no colour, and no
    screen or command text. Enter goes to the pane; nothing is answered in
    the Inbox. It leaves when the pane stops waiting, wherever the prompt
    was answered. One row per pane: a plan to-do, else a prompt to-do, else
    the notification row; no prompt row shows before the plan dialogs are
    read. The pane's newest Needs-you notification row is hidden while a
    to-do lists it (the bell still counts it while unread). A turn that
    ended on a question and a shell command waiting on stdin stay as they
    are. Remote panes and bot workers are not listed. Like Fleet,
    notification mutes do not hide it, and it cannot be snoozed.
  - **Catch up** (2026-12-21): a `SegmentedControl` (Inbox | Catch up)
    under the title switches the list. Each visit starts on Inbox (the
    launch open below may start on Catch up). Catch
    up replaces the list and the header's actions; pinned security notices
    stay. It lists one row per pane whose agent finished a turn since the
    person last opened Catch up, newest first, from the daemon's run
    history (the record the phone's history reads). Each row reads
    `<workspace> · <pane name>` (13px, 500) with the turn's time, then the
    agent's own last message as plain sans 13px text, never a link or
    markup, clamped to 4 lines, with Show all (ghost) when it runs past
    them; its label starts on the words' left edge. A failed turn quotes its provider's error text instead, when
    there is one.
    Then one 11px muted line: the outcome word ("Done", "Failed", "Ended",
    or "Needs you" in `--attention-text`), "Closed pane", and "+N earlier
    turns" ("+1 earlier turn"). The status mark is the sidebar's (`StatusMarkView`, quiet):
    a muted check, a red ✕, or an attention ring. Ended draws none.
    Needs you means the open pane waits on the person now (a prompt, or a
    turn that ended on a question). A turn without the agent's words (an
    agent whose hook carries none, a failure without provider text, an
    ended run) reads "No message came with this turn." in muted 11px. A
    closed pane's row names its workspace and agent, is dimmed, and
    Enter says in one polite line that there is nothing to go to. Enter
    or a click on any other row goes to the pane. Opening Catch up moves
    the seen marker to the newest run. The rows stay for the visit; the
    next visit shows only newer turns. The first visit ever looks back
    one day. Switching back to Inbox and again to Catch up in one visit
    shows the same rows. Empty: one muted line, "Nothing new since you
    looked <time ago>." (when Catch up was last opened). At most 100 panes, then a `ui-note` "N more panes not shown".
    The first row takes focus when the rows show; J/K, the arrows,
    Home/End and Esc work as in the list. No colour
    beyond the marks and the Needs you word, and no wash.
  - **Open on launch** (2026-12-21): Settings › Notifications "Open the
    Inbox on launch" (off by default, saved with the session). When on,
    the panel opens once when the main window first shows, after the saved
    session is restored, the window is visible, and no first-boot surface or dialog (the
    wizard, the hooks prompt, the tour), Settings or the command palette is
    up or queued, so no press in a dialog closes it: on Catch up when it has
    new turns, else on the Inbox list. A screen that clears more than a
    minute after the restore gets no launch open. Checking reads only; the seen marker moves when Catch up is
    shown, as always. It never reopens on its own after the person closes
    it (a renderer reload included), stays out of the way if the person
    opened or closed the panel meanwhile, and does nothing in any other
    window.
  - **Task supervisor record:** news, one per supervisor call
    that canceled anything, kept by main apart from notifications, so no
    workspace or category mute and no agent action hides it. The bot row's
    recipe: an org-chart icon, `<supervisor workspace> · Task supervisor`
    over the reason, then one 11px muted line `Canceled 12: Build 7, Docs 5`.
    The reason is the supervisor's own words: plain text on one line,
    whitespace collapsed, cut at 200 characters with an ellipsis (its
    tooltip is the same cut line). Read, unread, archive and Clear apply;
    it cannot be snoozed. Enter opens Settings › Roles & fan-out. An
    unread one raises the bell count only (no toast, no OS notification),
    and no mute takes it off the count. No colour beyond the unread dot.
  - **Counts:** the header count (to-dos plus unread news) shows only while
    open; the bell keeps counting notifications. No rail item or badge: a
    bot to-do is a third place its question is written, opened on demand.
  - **Row keys** act only on a focused row: no Ctrl, ⌘ or Alt, matched on
    the physical key, ignored while an IME composes. J/↓ and K/↑ move,
    Home/End jump, Enter opens where it is answered (the bot's chat, a
    card's thread, a work item in the Work panel, the asking pane), U
    toggles read, E archives and focuses the next row, S snoozes (on a
    snoozed row it unsnoozes), X picks (Shift+X a range), Esc drops the
    picks or else closes, Shift+Esc marks all read.
    E, U or X on a to-do does nothing and says so in one polite line.
    Backspace is not bound. The shortcut sheet lists them as an Inbox
    group.
  - **Pick mode:** a news row's checkbox takes its icon's place on hover or
    focus, and on every news row while anything is picked. The header then
    reads `N picked` with Mark read, Mark unread, Archive and Snooze
    (ghost). Clear archives all news; to-dos stay. Archiving a look around
    suggestion here dismisses it on the bot's page too.
  - **Snooze:** the Worktrees grammar (1 hour, 1 day, 1 week, Until it
    changes, Cancel) as ghost buttons under the row, or under the header for
    the picks; Esc closes them. A bot row or an A2A task can be snoozed, a
    to-do included; a notification cannot, and says so. A snoozed row sits
    in a folded **Snoozed N** group at the end (a `ui-note` toggle with a
    chevron, folded each visit) with Unsnooze under each row; its second
    line says until when ("Snoozed until <time>" or "Snoozed until it
    changes"), it has no unread dot, and it is not counted, read or picked
    there. The choices and Unsnooze sit above the row's divider. A snoozed to-do still counts on its
    source's badge (the Bots rail): the snooze is the Inbox's only.

### PC switcher

Another computer is a **scope** of the Workspaces page, not a page and not a
column: the sidebar title switches it. With **0 web-paired computers** the
title is the plain "Workspaces" and nothing else changes (single-PC users see
no difference). A2A-only peers stay on the Remote page.

- **Title:** "Workspaces ▾" while this computer is selected, "Workspaces ·
  office-mac ▾" while a paired computer is; the host name keeps its own case.
  The list below is that computer's workspaces (opened as shadow
  workspaces), and the count is that list's. Its rows ARE the local row
  component (WorkspaceItem and its pane rows) reading a read-only projection
  of that computer: the host's order and 1..n numbering, status mark,
  needs-you card, idle label, branch line, and the
  expandable pane rows ("✳ Claude Code · w1-1") — filled only from what the
  host sends. Inside the host's own list its pane rows carry no "@host"
  origin mark. What the host does not send (unread, the done dot, the
  question text, git sync counts, stashed panes) and every local-only action
  (menu, rename, drag, drop, archive) are absent, never faked.
- **Dropdown** (the pane menu's look): this computer first, then each
  web-paired computer as a monogram row with its state on a second line —
  Online, Offline · last seen 14:02, Not checked yet, needs repair, or not a
  secure connection — and its needs-you count. The selected computer is the
  checked row. Under a divider, one "<name> settings ›" per computer opens
  Mute / Unmute notifications, Open Remote page and Pair again, with View
  only or Can type and how to revoke underneath. A host added with its
  operator link says so and suggests pairing again with a code; for a host
  paired before the credential kind was recorded, the menu names both ways to
  revoke and promises neither.
  An SSH host whose tunnel needs a person reads "SSH needs you" or, when
  its host key changed, "Identity changed" on the second line instead of a
  state, and the row opens the host check rather than switching to it. The
  last row, "+ Add PC over SSH…", opens the Add PC over SSH dialog.
- **Badge:** one `--attention` number badge beside the title, the sum of
  the needs-you of the computers **not** selected (this computer's Fleet
  count counts while a host is selected). The selected computer has none —
  its rows are the evidence. No amber, no wash.
- **Collapsed sidebar:** with a computer paired, one item at the top of the
  rail's workspace list — the computer glyph for this one, the monogram for
  a host — carrying the same badge and opening the same dropdown beside the
  rail. The rail's workspace avatars follow the selection: a paired
  computer's own workspaces (same avatar look), this computer's again when
  it is selected. A paired computer gets a new-workspace `+`, here and in the
  expanded sidebar's header, only when it granted this desktop workspace
  creation (an SSH-added host that advertises it); the workspace and its
  shell are created on that computer, never as a local stand-in.
- **Keys:** rebindable `Alt+Shift+↑/↓` cycles computers (as `Alt+↑/↓`
  cycles workspaces), `Alt+Shift+Home` returns to this computer; they are
  Settings › Shortcuts rows like any built-in, claimed only while a computer
  is paired and no custom keybinding sits on that chord. Never
  `Ctrl+Alt+digit` (AltGr on Windows). The dropdown walks with the arrows,
  Home and End; Escape in a settings submenu steps back to the list.
- **Shadow panes:** no split, no new pane and no layout snap (the host owns
  the layout); a new browser stays in the ⋮ menu as "Browser (this
  computer)". A host's terminal keeps the user's font size: a grid the pane
  cannot hold scrolls inside it (letterbox), never shrinks to fit.

### Bots

The agent factory's bots, read and talked to like a messenger (owner
decision 2026-10-13). A bot has no pane of its own; its workers are agent
panes in hidden task workspaces, and they are shown here, under their bot,
instead of in the Workspaces sidebar. A bot's worker is listed nowhere
else (owner decision 2026-10-14): not the sidebar (the active workspace
included), not Fleet's board, review queue or counts, not the rail and
status bar badges, `fleet_triage` or the phone's sidebar.

- **The look (owner decision 2026-12-31).** Bigger and calmer than the rest
  of the app, on this page only: text 15px on a 24px line, secondary lines
  13px / 18px, names and card titles at weight 600, generous rows. Cards and
  bubbles are flat neutral fills without an outline, 20px round. Orange is only
  the words "needs you", a dot or mark that says so and the counts, never a
  border or a card's fill. One plain sentence and at most
  one button per notice; the rest is behind **Details**.
- **Shared parts**, in `bots.css`; every surface of the page is built from
  them. `.wmux-bots-look` on a surface sets the type and turns the `Button`s
  in it into pills: 34px (`sm`) or 44px (`md`) high, a neutral fill, the
  primary in `--primary-fill`, what destroys on `--bots-no`, a light
  red fill (4.5:1, bubbleTint.test.ts); no outline and no bevel. The working
  rail keeps the app's sizes until its own part.
  `RoundButton` (BotsParts.tsx) is a 36px round icon button on the raised fill
  with a faint shadow; `pill` shows its label in words on a neutral fill.
  `GroupCard` is a filled card with an optional head and action over raised
  rows parted by hairlines; `.wmux-bots-tile` is a row's 36px icon tile.
  `.wmux-bots-bubble` is a message.
  Fills, on `.wmux-bots`: `--bots-fill` (text 7% on the page), `--bots-fill-2`
  (12%, a button on a card), `--bots-raise` (white 10% on the page: a row on a
  card, a round button). Not `--selection`, which looks redefine and which
  means selected. Muted text on a fill is `--text-subtle`.
- **Layout:** the conversation list is a 256px column on `--bg-mantle` that
  meets the body at one `--stroke` seam. The body is the chat on `--bg-base`,
  then, when one is open, a 6px drag handle whose centre line is the one seam,
  then the **side panel**, 400px until it is dragged. It is the one place for
  what is not the conversation: a worker's terminal, tasks that wait or can
  resume, work items, files, activity, a thread, all suggestions. Closed until
  the owner opens it; with nothing open there is none. Under an 800px-wide page (an
  ~860px window) it is one column: the list first; a conversation opens over
  it, with a round back button at the left of its header and, for a bot with
  workers, a round workers button (an icon and the count) at the right that
  opens the bot's worker tree as a popover.
- **List:** the 20px / 700 title, then three round buttons in every state of
  the page: Search, `⋯` without a raised fill (the page menu: Guest bots; Stop
  all bots, when main offers it, whose confirm also says when routines of bots
  that are off pause too; Resume all while bots rest because of it) and `+`
  (Add bot, Add team, New group chat, New folder). Search opens a filter field
  under the header (Escape closes and clears it) that also matches message
  text; a row matched by its messages previews the match and shows that message's
  time, and a click on it leads to that message as a link to it does (Side
  panel), or opens the chat where it cannot be opened. A row is a 40px
  avatar, the 15px / 600 name with the newest message's time in 12px, and one
  13px muted preview line (the owner's own as "You: …", a group's prefixed
  with who spoke, "In <group>: …" for a bot whose newest post is in a group);
  11px 12px padding, 14px radius. While a bot works and nothing of it is
  unread, the line says what it does now instead. The selected row is the
  `--selection` fill, hover `--hover-fill`. At the end of the line sits the
  orange needs-you count, else a neutral count of unread bot messages (this
  session), 22px round.
  Every bot is a 1:1; the rest are the **group chats the owner made** (owner
  decision 2026-10-15). A 1:1 and a group are separate conversations, never
  mirrors: each is its own thread with the work started from it
  (`dm:<bot>`, `group:<id>`). A workspace whose General is no group's shows
  what its bots say there in their 1:1s. They follow by latest activity;
  only Needs you and folders stand above.
- **Archive (owner decision 2026-10-21):** a deleted bot whose 1:1 holds
  messages sits under one muted 13px fold at the list's foot ("Archive", its
  count, a chevron; open while searching or while one of them is open), its
  name muted with "(removed)". It opens read-only: no composer, no settings,
  Files alone in the header; under its note **Remove from Archive**, a
  destructive secondary that asks in place (the chat leaves the list for good,
  its messages stay saved).
- **Folders:** the owner files live bots in named folders above the unfiled
  conversations. A folder's header is a 13px / 600 button: a chevron, the
  name, the count of its bots (none at zero) and, open or collapsed, the
  strongest mark of its rows (needs you, else unread), which is in its
  accessible name too. No fill or rule; hover `--hover-fill`. Open or collapsed
  is kept; a search opens the folders holding a match and hides the others.
  Its rows are the list's rows, one step in on the `--border-soft` guide (9px,
  the rows 4px past it), newest first; folders follow their newest member, an
  empty one comes last. A bot is in one folder; a group chat and an Archive
  row are never filed. Right-click or Shift+F10 / the Menu key on a bot row
  opens **Move to folder** (each folder, New folder…, Remove from folder); on a
  header, **Rename** (in place) and **Delete folder** (InlineConfirm; its bots
  go back to the list). Folders are the owner's alone: a bot never sees one.
  **Several at once:** the open conversation's live bot is always selected.
  Ctrl-click (⌘-click on macOS) adds or drops another live bot, Shift-click
  takes the range from the anchor over the rows on screen; neither changes the
  chat. Selected rows wear the `--selection` fill. From two on, a slim text bar
  above the rows reads "N selected", **Move to folder…** and **Clear**; Escape
  clears too. The row menu acts on the selection when opened on one of its
  rows. **Dragging** a live bot's row (a selected row takes the whole
  selection) onto a folder or the unfiled rows files or unfiles it; the target
  takes `--hover-fill`, a drop that changes nothing is not offered. The menu
  stays the keyboard path.
- **Workers in the list (owner decision 2026-10-14):** a bot's workers nest
  under its row on a `--stroke` guide under the avatar: the Sidebar's status
  mark (running a muted dot, waiting on the owner the attention ring, an error
  a cross, done a check; a cancelled or unknown one no mark and the word
  "Cancelled" or "Not running"; a starting one the running dot and
  "Starting…"), the fan-out mark and the task's title in 13px, what a waiting
  one asks in the needs-you text, and the branch with its `+N −N` counts. Live
  ones first, then ended ones while their workspace is open. A toggle (the
  count and a chevron) sits at the row's right edge under its time. The open
  conversation is one group: its row and its workers in a single `--selection`
  fill, nothing boxed inside; its workers are unfolded, other bots' folded
  until toggled. A click shows the worker's terminal in the panel beside that
  bot's chat; the shown one reads in the title weight. The panel never opens by
  itself. A group row lists none.
- **Group chats (owner decision 2026-10-15):** the owner makes them — `+` ›
  New group chat opens a dialog: the workspace (those with bots), a name
  and a checkbox per bot of that workspace, with one muted line saying a
  group's bots are that workspace's only (they share it and its
  repository); a workspace with fewer than two bots says so and Create stays off,
  as it does with no name or fewer than two bots ticked. The group made
  opens. A group's header opens the same dialog to rename it, change its
  bots, or Delete group (asked in place: its messages stay saved, the row
  goes). A group with nothing said yet reads "Write the first message:
  every bot here answers and introduces itself.", or, in a group with a
  coordinator, "Write the first message: it goes to <lead>, who leads this
  group and hands the work on." Nobody greets first in a
  group and no "joined" line is drawn: each bot the owner's first message
  reaches introduces itself in its answer (its wake asks it to; no canned
  card), and a bot's greeting stays in its 1:1. A room the owner had
  written in before group chats became a group named after its workspace,
  with that workspace's bots, reading on in General; a room the owner never
  wrote in is just no longer listed. While all or part of the list cannot be
  read, one line in `--text-sub` above the rows says so, with Repair…
  (secondary, small) under it. Its dialog (440px) says in two short lines
  what happens, with the one that matters (add the bots in the group's
  settings) in `--text-main`, and has one button.
  In a group chat a bot woken by the owner's message or another bot's
  mention may react instead of speaking, and one that stays silent leaves
  an acknowledgement (shared/botGroupProtocol.ts). These sit under the card
  they answer as one row of 20px chips: one chip per emoji and kind (a
  picked reaction and an acknowledgement of the same emoji are two chips),
  with `--selection` fill, 11px `--text-sub` text, and a tabular count when
  more than one bot left that chip. The chip's label names who reacted ("Lead reacted ❤️")
  or, for acknowledgements, who saw it ("Verifier saw this"). The emoji are
  the bots' content, like an emoji in a message, so the no-emoji rule for
  chrome does not apply. No colour, and nothing to click: a reaction is
  read, not answered.
- **Avatars (owner decision 2026-10-16, the Mochi crew):** a bot's avatar is
  the picture the owner set, else its **Mochi character**, one of eight (Loaf,
  Nova, Plume, Wink, Momo, Pip, Koa, Nub; "Mochi Orb Crew v2", drawn by Grok).
  The character is the bot's **identity colour slot**: slot *i* of
  `BOT_IDENTITY_HUES` is character *i*, whose body wears that colour on every
  look. The slot is per room, oldest bot first, in a fixed spread order, and a
  bot keeps it while it exists. The add form's not-yet-made bot is a still grey
  mochi. One shared `BotAvatar`; each instance owns its gradient ids.
  **Motion** (the one perpetual avatar motion): at rest a character breathes,
  blinks and makes one signature twitch every few seconds; while its bot runs
  (the list row and the chat's header) it hops. Transform only. At 24px and
  under it only blinks. Paused off screen; `prefers-reduced-motion` stops all
  of it. Sizes: 40px in the list, 38px in the header, 20px beside a name above
  a run. A group stacks two of its bots' avatars and "+N". A dot on the avatar's corner in the list only says a bot is
  parked or stopped; every other state is words.
- **Needs you:** the one coloured mark is the attention badge on a bot's
  row: its open questions, its open plan (its newest; an older plan left
  open is superseded) and open proposals, plus its workers waiting on the
  owner — a waiting worker its bot's open question already asks about (the
  question's task) counts once. Two more count (owner-approved plan
  2026-12-23): the bot itself while an error keeps it stopped until the
  owner brings it back, and each of its blocked workflows the owner has not
  cancelled and no newer one in the same thread supersedes. Not counted: a
  bot the owner paused (its blocked workflows neither), one that comes back
  by itself (the usage limit until a time, out of turns), and one turned
  off. What a bot asks in a group counts on that
  bot's row too, and while nothing it waits on is in its 1:1 the row leads
  to it: a click opens that group with the newest waiting card's thread
  beside the chat. Group rows carry none (every question has a bot that asked it), and the
  rail badge is the sum of the bot rows — one count, read from one model.
  While the bots are paused nothing on the page can be answered, so
  nothing is counted (rows and rail alike).
- **Needs you home (owner decision 2026-12-22):** one row pinned at the top of
  the list (hidden while searching): a 40px round neutral icon, "Needs you",
  one muted line ("3 waiting on you" or "Nothing waiting") and the orange
  count, the sum of the bot rows' and the rail badge's own number. Chosen, it
  takes the chat's place under the same header (the icon and "Needs
  you"): one summary line, "3 things wait on you, from Lead, Dev.", then one
  section per bot that waits, the newest first: its 20px avatar and name, the
  count in the needs-you text, a muted **Open chat**; its waiting cards newest
  first, drawn as in its chat and answered right there, each with its files
  and one muted "Asked in <conversation> · <clock>" that opens it; its blocked
  workflows with Cancel; first of all the bot itself when an error stopped it
  (Stopped line, below); then its workers waiting on it, each a filled row with
  the needs-you dot, the title, what it waits for in the needs-you text and
  **Open** (one stopped with an error has the danger dot and words). With
  nothing waiting: "Nothing waits on you right now." centred, and one muted
  hint. While the bots are paused nothing waits.
- **Chat header:** one 64px bar, two lines, nothing floating over the
  messages. At the left the 38px avatar and the name (16px / 600), one button
  that opens the bot's settings page (a group's opens its dialog); under the
  name a 6px dot and one 13px **live line**. It is one state, the first that
  holds: Off; Stopped by an error, or Paused; Resuming…; "N waiting for your
  approval" ("… your answer" when not all are approvals), the dot in
  `--attention`, a press going to the next card that waits in this chat, oldest
  first; "Waiting for your answer" when it waits elsewhere; "Working · 0:14" in
  tabular figures, the dot in the bot's colour, or "Working on <task>" for a
  live worker; Resting. A turn that runs in this conversation is a button: its
  press shows the turn's line with **Stop** above the composer, and beside what
  waits on the owner it stands too, so Stop is always one press away. While the
  owner lets the bot type in a pane, "Controls a pane" stands after it (in place
  of Resting) and opens that pane's own card (Take back, 30 min more). Its
  presses are their own buttons, beside the settings one, not in it. A group's
  line is "N bots", or its turns: "<bot> working · 0:14", "2 bots working". At
  the right end: the narrow layout's workers, the **Terminal**
  pill only while a worker of this conversation has one, one round button for the
  side panel (it closes what is open, and opens the tab last used; a group chat
  has it only for tasks with no terminal), and the settings. To-dos, files and
  activity are the panel's tabs, never pills of the header; a card or a link that
  leads to one opens it there. The owner's word for a bot's work items is
  **to-dos** on the card, the tab and the panel; "work" is what a worker or a
  turn does.
  The messages, the turn's line and the composer sit in one column capped at 660px
  (never past 720px), centred; beside a side panel the column fills the chat.
- **Bot settings page (owner decision 2026-10-29):** a bot's settings
  live only here; Settings › Bots keeps what applies to every bot, and its
  bot rows are link rows ("Open settings ›") that open this page on the
  Bots page (while the bots are off the rows are disabled under one muted
  line, "Turn Bots on to change a bot's settings.", since the Bots page is
  not there). Every way in (the chat's ⚙ and header, Settings › Bots, any
  "Open settings") goes through one store ask (`openBotSettings`), so it
  lands on the page, never at the top of Settings. The page takes the
  chat's place in the body (the list stays; under the 800px layout it opens
  over the list as the chat does).
  **One page (owner decision 2026-12-31), no section nav:** one column, at most
  660px, centred. On top the 72px character, the name (20px / 700) and one
  live line: Off, "Paused by you", Parked, or On with its presence ("On · Idle",
  "On · Resuming…"), then today's turns of the cap; under it, when there is one,
  the first thing that keeps the bot from new work (below). The round back
  button stands at the top left, the page's one Pause, Resume or Turn on at the
  top right (the last two primary). An engine error is a filled card right under
  it with its Fix, its details, and Change engine where only that helps. The
  page's ground is `--bots-fill`; the groups are plain raised cards on it (white
  12% on `--bg-base` here, 20px), with no ring, fill or hairline around them,
  and a field in a card is `--bots-fill` again. Muted text is lifted towards
  `--text-main` so that a row's line reads at 4.5:1 on both
  (settingsGround.test.ts). The
  `GroupCard`s stand under 14px / 500 muted names:
  - *What it can do:* Run commands and keep files (Keep files where no
    commands run), Search the web, Look around, Who can ask, the panes handed to
    it (only while there is one), Everything it can do (by engine).
  - *Connections:* its recipe, Connected apps, Code repository, Connected
    folders, Work folder.
  - *Memory and routines:* Memory, Skills, Routines (each a link to it in
    Schedules), Tidy its notes at night.
  - *Basics:* Name and picture, Job (its own, else its template's starting
    job with a hint naming the template), Engine (with its readiness and Thinks
    on), Daily limit (turns a day, turns an hour, empty for none, workers at once;
    then Today, below).
  - *More:* New conversation and Stop and rest, with one line on what it does
    more than Pause, then **Advanced**, a row
    that opens one more card: Workers (what they run on and their model), Wakes up on,
    Command history and rules, Handed panes while there is none, Workspace
    (read-only), Export to a file, Delete bot.

  **A row** (`SettingRow`, BotSettingsRow.tsx) is at least 58px: its name (15px
  / 500), at most one short 13px muted line, and at the right its value (muted,
  cut with an ellipsis, as typed, saved or not) with a chevron, or its Switch or
  button. The whole row is the button that opens it in place; where a control
  stands at the right, an underlined **Details** under the line does. What a
  closed row holds stays as it was left. A longer text is behind the row or
  Details, or goes when it only repeats the name.
  **Never behind a press**, in the row's one line: what costs (web search,
  Look around, the nightly tidy-up, today's cost estimate), a limit that can
  surprise, what leaves this computer, what cannot be undone, and who else may
  give the bot work (Who can ask: the mode's people in numbers, "Anyone who
  opens an issue or pull request…" while a trigger asks for no trusted author,
  and that the owner's other bots can hand it work). That line wraps, it is
  never cut. A bot on Hermes goes online by itself: "Always on" stands where the
  switch would, and one from before its web use was marked has one line and one
  button for that under the row, confirmed in place, with no way back.
  **Connected apps** opens every enabled library connection with a checkbox,
  ticked where its workers get it; a tick that
  gives the bot a connection which reaches anything first asks in a quiet
  alert dialog: one grouped row per thing it reaches, and where it reaches
  far, a muted "This connection reaches far." and what to narrow, with Edit
  connection… (words only, no tone colour); an untick, or a connection with
  no tool picked, acts at once; under an app the bot looks things up in
  itself, one muted line: "Reads when you ask", the routines that read it
  (each a link to it in Schedules) and when it last did; an untick of one a
  routine reads asks in place, with the primary; Add connection opens the
  dialog scoped to this bot.
  A My Hermes bot shows no commands, web, Look around, Who can ask, recipe,
  apps, routines, workers or wakes, and no worker limits: it starts no wmux
  workers and holds only `room_post`, so it
  can do two things — talk with the owner in its own chat, and use its
  Hermes's own tools under that Hermes's approvals — with one muted line
  on what it cannot (start wmux workers, read other chats or rooms,
  schedule wmux routines). The form fields — name, picture, job,
  repository, limits, models and effort, workers run on, web search, the
  commands switch, who can ask — are a draft saved by one footer Save (primary)
  beside Cancel. The footer is there only while something changed or was
  refused, with the muted line "Changes apply
  from the bot's next turn." or the refusal in red; Save sends one
  bot.update patch, then the picture, then the commands switch, and a bad
  name, model id or limit is refused before main is asked, its row opened and
  focused. Actions act at once:
  Pause / Resume / Turn on, the engine switch (with My Hermes's native
  confirm), connection ticks and Add connection, folders, Look around, skills
  and memory, New conversation, Stop and Delete bot. Leaving with unsaved changes (back,
  another conversation, another bot's page) replaces the footer with an
  InlineConfirm ("Leave without saving? …", Discard changes as the primary,
  Keep editing); leaving the Bots page itself (the rail, a shortcut,
  Settings) asks the same way, through the route's leave guard. A link may name
  a row: it opens, scrolls to the top and takes the focus. While the bots
  are off every row still opens, its fields are disabled and only Delete bot acts.
  What keeps the bot from new work (owner decision 2026-10-16) is one of: paused
  by the owner, stopped after errors, the usage limit until a time, out of turns until a
  time, out of worker time for today (with its reset), its workers at its
  cap, the factory's workers or agent slots full, its queue full. Today, in
  Daily limit, has one muted line per limit in
  tabular figures: turns this hour (only with an hourly cap) and today,
  used and left; worker time used of its cap; worker slots in use of its cap (the cap counts slots held, so a task in
  review whose worker still holds one is named: "2 of 3 · 2 held by tasks in
  review");
  the queue of its cap (only when not empty); a line at its limit in the
  caution yellow. Above those limits (owner decision 2026-10-18), when wmux
  holds a usage reading for it, the account a Claude Code brain runs on
  (its name, or "Default Claude login") and that account's 5-hour and
  weekly limits ("5-hour", "Weekly"), percent used with the reset time;
  below them, once a turn reported one, the engine's cost estimate, "Cost
  ≈ $0.50 today · ≈ $2.25 in all (API-equivalent)", never a charge (a
  subscription is not billed it; the hint says so). Every Today row is one
  two-column grid: labels never wrap and every value starts at the same x.
  The models: its own model and effort (claude-sdk) and its workers' model
  and effort, each the model combobox of Settings › Agents roles and an
  effort Select; an invalid model id is refused in one red line before main
  is asked, and main checks it again; a stored model main would not pass on
  shows a warning and opens empty. Workers run on: a native Select of
  Default (the presets' engine) and each installed engine with a worker
  guard, one not installed listed but disabled.
  Pause is a neutral secondary that parks the bot at once,
  with no confirm; New conversation a neutral secondary that asks in place ("Start a new
  conversation with <name>? It forgets this conversation; its open cards
  and queued work stay."), its result a toast, mid-turn saying to stop the
  turn first; **Stop and rest** (owner-approved plan 2026-12-23) — the
  bot's turn and its workers stop, and it takes no new turn until the owner
  resumes it — a destructive
  secondary that asks in place, naming what stops and how many routines go
  quiet until then ("Stop Lead and let it rest? … 2 routines go quiet until
  then."); Resume brings those routines back at their next slot, with no
  catch-up run, never one the owner, the bot itself or an off switch
  paused (a stop from before this plan reads as the owner's) — the solid red only on its final confirm,
  never a window dialog; Delete bot, under Advanced, the same, "This cannot be
  undone." beside it, its confirm saying what happens: its messages stay, its running workers stop, its routines
  go. A stop's result is a toast naming what stopped (counts at zero left
  out) and that the bot rests until it is resumed.
- **Skills (2026-10-16):** a bot writes its own skills — procedures, not
  facts — and the owner approves each one. On its settings page
  the Skills row (how many are approved, and how many wait for the owner) opens
  to one line each: the name, then muted
  where it stands ("approved 1.1.0", "waiting for your approval (1.0.0)",
  "approved 1.0.0 · update 1.1.0 waiting for your approval", "archived",
  or after "approved 1.0.0" the muted note that it changed since approval
  and does not load until the bot proposes it again);
  an approved skill's name is in the main text colour, every other one
  muted, and the description is the row's tooltip. An approved skill adds,
  muted, when the bot last read it ("last used 3d ago", or "not used
  yet"); one approved and unused for 30 days carries a neutral **Stale**
  tag (`--selection`, `--chip-radius`, 11px; no colour — it still loads,
  its tooltip says so) and stale ones sort first, longest unused first, so
  the owner can archive them. One whose text holds the value of a key stored
  since carries the same neutral tag, **Holds a stored key**: it still loads,
  and its tooltip says to have the bot use the key by its name. One that holds
  an inline command carries the same neutral tag, **Not given to workers**: the
  bot still reads it. A skill's name is a button (underlined on
  hover): it opens a Dialog (640px, Done) with the text as plain text, never
  formatted, each file under its name in 11px muted (SKILL.md, then its
  references) in a mono block on `--selection-subtle`: the approved version,
  then, when a proposal waits, the proposed one marked as not loaded yet. An
  approved skill whose files changed on disk says so and that its approved
  text cannot be shown; the changed text is never shown. Reading it here is
  not the bot's use. Each one not archived
  has a muted text button, Archive, which acts at once (a skill is
  proposed again by the bot, never restored by hand); a failure is one red
  line under the list. With none, one muted line says what a skill is. Under
  the list, **Teach a skill**, a muted text button, opens the bot's chat with
  a starting sentence in the composer, focused with the caret at its end, for
  the owner to finish and send; nothing is sent by itself. It joins after
  words already typed there (a 1:1's unsent text is kept in memory while its
  chat is closed). Beside it, **Ready-made skills** opens a Dialog
  (640px, Done) with the skills that come with wmux: name, one line on what it
  does and works best with, and a small neutral Offer button, which puts it on
  an approval card in the bot's 1:1. One that waits says so in muted text, and
  the footer then has Open the chat; one the bot has shows Try it (ghost),
  which puts an example sentence in the composer. Then **My skills**, a
  Dialog (640px) with the owner's own: name, muted version and source, two
  lines of its description, a small neutral Give to bots, a muted Remove that
  asks in place; the footer has Add a folder and Add a file (secondary) and
  Done. What was read is shown before Keep (the one primary): where it came
  from, a list of what changed or stays out and why, the description to
  shorten when it is over 300 characters, and every file as plain text. Give
  to bots opens the skill window below; no bot starts ticked. A My Hermes bot,
  which proposes no skills, has none of the three buttons. A proposal is decided on its
  approval card in the chat, the same card as every other approval
  (Approve / Deny, no Always allow — a rule never covers a skill, and the
  owner's typed "ok" does not approve one), titled "Add the skill <name>
  <version>?" or "Update the skill …", its body the bot's one line, what
  Approve and Deny do, then the change as a `diff` code block (removed
  lines `- `, added `+ `), always whole, never cut; the card's title and
  wmux's own sentences are in the app's language, the text stays as written.
  A proposal too long for a card has none: a system line in the chat and a row
  above the skills list each have a small neutral **Open to read**, which opens
  the skill window; the line counts under Needs you, and stands there, until the
  owner decides. The window is a Dialog (640px): the bot's own words are led in
  as such ("Ada asks:", "Its description says:"), one muted line says when the
  text came from outside or that nobody knows, another that wmux cannot judge an
  instruction, then it shows one file at a time as plain text in a mono block that
  scrolls. Its files are neutral toggle chips with their size, "not opened"
  until opened, and What changes comes first when the bot has a version. Under it,
  a checkbox per bot with what it has now and any waiting proposal of its own
  that the press drops; only the proposing bot starts
  ticked. The footer says how many files are left to open; Approve (the one
  primary) works once none is and a bot is ticked. Deny is beside it, Not now
  leaves the proposal waiting. A bot that did not get it is a red line in
  place of the text. A text from outside is read to its end: the lines worth a
  look come first (a list of quiet text buttons, each leads to its line, which
  then stands on `--selection`), and a file counts as read once it was scrolled
  from its start to its end; a jump to a line does not count. One the bot
  proposed after reading outside text also asks "Did you ask for this skill?"
  with the owner's message, in place of the bot's words, says which pages the
  bot read only the start of, and is at most 32 KB.
  The Dialog with a skill's text leads to the same window
  twice: **Give to other bots** (secondary), and **Back to <version>** (ghost)
  when the version before is kept. In a conversation that has
  read outside text or may hold something from a signed-in app, only a new
  skill the owner's own message asked for gets a card: it starts with why it
  is asked (for a signed-in app, that later conversations can search the web
  with the text) and the owner's message, then shows
  SKILL.md and each reference whole in fences of their own; one too long for
  a card waits in the skill window.
- **Memory (2026-10-21):** the Memory row (how many entries) opens to what the bot
  keeps for its later sessions, in three lists: its own notes, About you
  (the owner's profile) and People (who the owner mentions, one entry each:
  who they are, what to mind), the last two shared by every bot. Each list's muted title
  carries how much of its limit is used ("312 of 2200 characters"); its
  entries are main-text lines, each with a muted Edit and a muted Remove that acts at once;
  the title line has a muted Add, and
  a list with entries a muted Clear that asks in place (InlineConfirm,
  the solid red only on its confirm, which says whose sessions start
  without it). An empty list is one muted line; a muted hint under all
  says changes apply from the bot's next session (on a Hermes bot, that it does
  not load them, and its notes have no Add); a failure is one red
  line. Add and Edit (2027-01-01) open one editor per list, no dialog and no
  confirm: under the entries for a new one, in the entry's own place for an
  edit. It is a text box over one line: the use of the limit as it would be
  with these words (muted; "N characters too many" in `--text-sub` as soon as
  they do not fit), then a ghost Cancel and the primary Save. A refusal takes
  that line's place in red and says why in plain words; what was typed stays.
  When a bot changed or removed the entry meanwhile, a `--text-sub` line over
  the box says so, the newer entry stands in the list, and Save reads "Add as
  new". While an editor is open its list shows no other Add or Edit; Remove
  stays, to make room. Unsaved words count as unsaved changes of the page.
  A bot writes its own notes by itself, and its change
  to About you or People comes as an approval card (its title "Add this to your
  profile?", "Change this in your profile?" or "Remove this from your
  profile?", or the same with "people", the exact entry fenced, replace showing Now and Becomes),
  approved on the card only, as a skill is.
  Under a note the bot saved after it read a folder the owner connected stands
  one muted 11px line, "From your folder Bills · Mark as not private": the last
  words are an underlined text button, one press and no confirm, and the line then reads "Not
  private · Undo". The same line stands under a routine's text, a work item and
  the job. Under the stores a muted "Its other words from your folders" names
  those three when they have it, each with its line. No count, colour or badge.
  The press is for the whole text: what of it is not shown above stands under
  the title in 12px, folded to three lines when long, with an underlined "Show
  all" that has to be used first; a character a reader would not see is marked
  where it sits, with a muted line that counts them.
- **Memory upkeep (2026-12-07):** a row of its own: the
  Switch "Tidy its notes at night" (on by default for the subscription,
  off for a Claude API key), its line the cost, and behind Details a muted hint (the 3–6 AM window, one short
  call, rules and notes the owner wrote or approved never touched, the latest tidy-up undoable;
  after auto-off, a muted line saying so instead), then a muted "Last
  tidied {time} · N changes" with a muted Review text button, and a
  secondary "Tidy now" ("Tidying…" while it runs). An applied tidy-up is
  one centred system line in the bot's 1:1, "Tidied its notes · N
  changes", with the same muted Review. A bot whose Claude sign-in ran out
  (or was refused) parks at once and writes one system line "<bot> is
  signed out of Claude" over Claude's words, with a secondary Sign in that
  opens the sign-in for that bot's account. Review opens a Dialog "Last
  tidy-up": each change whole and left-aligned, its muted kind (merged,
  removed a duplicate), muted Before / After (or Already in) labels over
  main-text notes, a muted note on what Undo keeps, then the secondary
  "Undo tidy-up" and the primary Done, with focus on Done. No colour: the
  change is words.
- **Memory history (2026-12-08; all three lists 2027-01-01):** each list of the
  Memory row carries a muted History text button beside Clear. The
  owner's own adds and edits are rows like the bot's ("You"), and so is a change
  approved on a card ("Approved on a card"); in About you and People an approved
  add or replacement can be undone. What the owner removes, or approves
  removing, is gone for good. It opens a Dialog
  "History", its description naming the list, built as the tidy-up review: the last 30 days of changes,
  newest first, under muted day labels (Today, Yesterday, a date), each day
  one grouped list. A row is the 13px change ("Added an entry", "Replaced
  an entry", "Tidied · N changes", "Removed N entries") over a muted "who · time"
  line, then muted Added / Removed labels over the notes as words; notes no
  longer kept are one muted count. A row is selected on click (the
  `--selection` fill, `aria-pressed`); a selected row that cannot be undone
  shows its reason as one muted line. The footer holds the secondary "Undo
  this change", enabled only for a selected row that can be undone, and the
  primary Done, with focus on Done. Empty: one muted line. No colour.
- **What to remember (2027-01-01):** what the night found in the owner's own
  messages is one system line in a bot's chat ("Worth remembering from your
  messages: N"), open under Needs you until it is answered, with the secondary
  Look through. It opens a Dialog "Worth remembering": muted group labels (About
  you, People, a bot's notes) over one bordered list each. A line is a Checkbox
  (ticked at first), its muted kind (Add, Replace, Remove), its words in 13px
  main text, the entry it replaces as one sub line, and the muted source with
  the start of the message it comes from; Edit at the right turns the words into
  a text area in place. A line whose entry changed since is off, with one line
  that says so. Below the lists the switch "Suggest what to remember, at night"
  with its cost line, the same as in Settings > Bots. The footer holds the
  secondary Skip and the primary Apply. Closing leaves the lines waiting. No
  colour.
- **A bot as a file (2026-12-07):** Advanced has an "Export to a file" row
  ("Never its notes, repository or keys.") with a secondary Export…; it opens a Dialog listing, under muted labels, what
  goes (main-text lines) and what stays here (muted lines), then main's
  save dialog. A key in the bot refuses the export in one red line and
  disables Export. Add bot has the muted text button "Add from a
  file…" on a line above its buttons, which opens main's open dialog and then a Dialog: muted group
  labels (Comes, Asks you first, Off until you turn it on, Set up yourself,
  Not included, Warnings) over plain-text lines, the job in full, a muted
  note that each skill is its own approval card, then Cancel (focus) and
  the primary Add. The first turn-on of a bot added from a file is a Dialog
  listing what wakes it, Cancel (focus) and the primary Turn on. No colour:
  provenance and warnings are words.
- **Bring over from OpenClaw or Hermes (2026-12-07):** beside "Add from a
  file…", a second muted text button opens a Dialog listing the bots found:
  one bordered row per bot (name in main text, app and folder muted, a
  muted mark line "Already added as …" or "Used by …"); a row used by a
  bot here is disabled with its name muted. Nothing found is two lines:
  what, then where it looked. A muted footer says what is never read;
  Cancel (focus) is the only button. A row opens the "Add from a file…"
  Dialog unchanged, titled "Bring over <name> from <app>" with the folder
  as its description. No colour, as above.
- **Recipes (2026-10-21):** Add bot has a Recipe row above "Start from": a
  native Select (None, then the recipes in three groups — sign in with one
  click, an access token, your own OAuth client). A recipe sets the Custom
  template and prefills the job by the chips' rule (it replaces only its
  own prefill); a chip pressed after it clears it. Under it one muted line:
  what it does, which services it reads, "needs your own OAuth client"
  where it does, "macOS and Linux only" on Windows, and that nothing is
  connected by it. A recipe that comes with template skills ends that line
  by naming them: each is offered after Add as a skill proposal in the
  bot's 1:1, approved on its own card like one the bot wrote. It grants nothing. A bot made from one has a Recipe row
  on its settings page, in Connections: the recipe's name as its value, what is
  still to set up as its line, and inside one line per service it needs — the name (main text once
  ready, muted otherwise) and its state as a muted text button (Checking…
  until the library and its sign-in are read, Sign in needed or Token
  needed, Not given to this bot, Tools not picked, Ready to try — "· with a
  key" for a keyed connection — or macOS and Linux only) that opens
  Plugins › Connectors — then, while one has a step left, one muted hint,
  and once one is ready, one muted line saying wmux checks again when a
  worker starts (read-only tools, the command sandbox) and the bot says in
  the chat why if not. No colour: a state is words. No recipe offers a
  schedule while a signed-in task can run only once per bot conversation.
  The first-run panel offers the same form under its repository line, as
  the muted text button "Start from a recipe…".
- **Work folder:** the path is the row's mono line (where it will
  be, before there is one), a secondary Open folder at its
  end, a muted hint behind Details. There too, only when there are any, "Your versions,
  kept before the bot changed them": a mono line each with a muted time and
  a muted Restore, five at a time with Show more. Restore acts at once and
  says so in one muted line, since the replaced version is kept too; a
  refusal is one red line. Files dropped on the bot's chat go
  into the folder and a toast names them, and what was left out and why.
  Photos alone, up to what a message takes, are staged on the message with
  a secondary "Put in its folder" beside them. Delete bot's confirm
  says the folder stays. No fills, no chips.
- **Connected folders:** the row names them and says that nothing changes there
  without the owner's approval and, while the bot may search the web after
  reading one, that a search can carry words from them. It opens to one line per folder the
  owner connected (the path on a main-text mono line, a muted "When new
  files come" that opens that form on Schedules with the bot and the folder
  filled in, a muted Rules and a muted Disconnect that acts at once), then a secondary "Connect a folder…".
  Rules opens, under its line, "Changes there" (Read only / Ask me first, a
  segmented control) and the folder's two switches, each with a muted hint; one that came on by itself (Downloads) is shown open, with one muted
  line that says why. A folder that is not taken is one red line. Add bot and
  the first screen have the same button under where the bot works, with a mono
  line and a muted Remove per picked folder; the rules stay on the bot's page.
- **Commands (2026-10-21):** for every Claude SDK bot, under What it can do,
  "Run commands and keep files" with a
  Switch (on by default; off, the bot holds neither the command nor the file
  tools) and one line on where they run; where the bot runs no commands (no OS sandbox, an older
  Claude Code) the row is "Keep files". Under Advanced, "Command history and
  rules" (else "File history", without the rules) opens to Recent, main's decisions newest first, 20 at a time
  with a muted Show more: the command or path on a main-text mono line,
  under it one muted line — Allowed, or Refused in the danger red (the
  word only), the time, the tool, where it was decided (a reviewer
  verdict with its risk and rationale) and main's reason. A command that
  needs an owner rule (not on the list, a script, or refused by the
  reviewer; never a built-in or the floor, never a line holding two such
  commands) carries a muted Always allow that adds a rule for exactly that
  command, after one caution-yellow line (every rule: a program not on
  the list may run code from files in the bot's folder), "This lets the
  bot run code from files in its folder, which the bot can change. It
  still runs in the sandbox: no network, and no files outside the bot's
  folder.", with Allow anyway and Cancel. A rule covers only a line that
  is that one command, with no redirect. Main's refusal shows as one red
  line. The reviewer itself is one factory-wide switch in Settings ›
  Bots, "Review unlisted bot commands" (on by default). Above it, "Bots'
  files": the place of the work folders on a mono line, a ghost Use default
  once another was picked, and a secondary Choose….
  Last, Your rules, one mono line each with a muted Remove that acts at
  once; empty lists are one muted line. No fills, no chips.
- **Messages (owner decision 2026-12-31, replacing the 2026-12-22 text on the
  page):** a bot's messages are neutral bubbles on the left (`--bots-fill`, at
  most 78% of the column, wider only for a code block or a table), the owner's
  are on the right (at most 74%) in the bot's own colour as a tint: its
  identity hue mixed into the page, 18% on light looks and 32% on dark, with
  `--text-main` at 4.5:1 or better on it (bubbleTint.test.ts). In a group, and
  for a removed bot, the owner's bubble is `--bots-fill-2`. 20px radius, 11px
  16px padding. No avatar beside a message. A **run** is one author's messages,
  each less than ten minutes after the last with nothing between: 4px apart,
  runs 18px. Where the author is not plain (a group; another bot or a guest in
  a 1:1; wmux's own request cards) a 20px avatar and the name stand above the
  run, a bot's in its identity colour.
  A bot's message longer than 900 characters or 14 lines folds to its first 12
  lines with a text-only **Show more**; the cut falls between lines, before a
  code block, table or heading it would break, what is under it takes no focus,
  and a card that waits never folds. The full date and time is the bubble's
  tooltip. A kind word (Verdict, Report; a refusal's red, a budget's yellow, a
  waiting card's needs-you text) sits in 13px at the top. A GitHub pull request
  or issue link is a chip that opens its thread beside the chat, else the page.
  Code blocks have a fill and no border, a muted language label, Copy on hover
  or focus and a 320px cap; an `html` block has **Preview / Code** above it,
  Code first, the preview in a sandboxed frame on white with links off.
- **Card grammar (a card that waits on the owner; owner decision
  2026-12-31).** It stays in the conversation, where it was asked, and is
  answered there: never a box at the composer, never sent to a terminal. A
  filled card, 20px round, 16px padding, no outline, read top down: the title
  (15px / 700); a 13px muted subtitle (its kind in the needs-you text; a branch
  or a repository in mono); what is asked; facts as rows, label left and value
  right; what must be known before pressing as a note on `--bots-fill-2`, 12px
  round; then the buttons, 44px high and 14px round. One or two share the
  width; three keep one line while they fit and wrap when not, none hidden.
  Refusing (Deny, Decline, Don't allow, Not now) is neutral, the recommended
  answer in the primary. Red is for a dangerous act only, one that cannot be
  taken back (a release, a command the agent flags as dangerous), with the chat
  view's grammar: Deny is the solid button, the go-ahead red on the light red
  fill (owner decision 2027-01-01). What the owner must know
  is never behind Details, and the delay before a press and the read-to-the-end
  rule (`Room/steadyPress.ts`) read the cards' own hooks: restyle them, do not
  nest them anew. "Open in Terminal" is a small link, only where the card
  cannot be answered in place. An open question is the room's question
  card, answered in place. A plan has Approve (the primary), Edit and Decline
  (an Edit hides the body while it is open), a proposal Approve and Decline
  (owner decision 2026-12-22: what a yes does is read before the answers).
  A key request takes Enter key (the primary) and, while no such key is
  stored, **I don't have this key** (secondary, also in the dialog): it acts at
  once, closes the bot's open requests for that key, and one notice says the
  bot goes on without it. A connection's key says to enter it in Settings ›
  Bots › Connections and has only Close request. A key stored for other bots
  has **Allow this bot** (the primary) and **Don't allow**. A request for an
  app takes **Connect…** (the primary; Go on… while a step runs, Pick tools…
  once the list is there) and **Not now**; its dialog (460px) says in wmux's
  words what the bot would get and which account is used, follows the steps,
  then lists the reading tools with a tick each and one line with the number
  left out; the bot's reason is last, labelled as its own. An app that needs a
  setup first says so there, and its primary is Open Connectors. Settings ›
  Bots › Keys starts with **Lock all keys**, which acts at once both ways and
  says how many workers already hold a key, with **Stop them** (confirmed in
  place). The dialog says what the key is and what it is for before the
  environment variable's name. A plan names a workspace by its name, never its
  id. The delivery line ("Sent to Lead", "Queued for Lead") sits under a
  message sent from here and stays "Sent" once the bot has taken it up.
- **Date and time, and new:** a centred 13px muted label ("Today · 3:05 PM",
  "Sun, Oct 11 · 8:37 PM"; the year only when it is not this one) at each new
  day and after an hour's quiet, no rule. A chat opened again marks what
  arrived since it was last read to its end with a muted "New" label and one
  `--stroke` hairline; what arrives while the chat is in view gets none.
  Scrolled up when something arrives, a floating "N new" pill above the
  composer goes back to the end. The read position is kept for the session.
- **Notices (owner decision 2026-12-31):** what wmux itself says in a chat — a
  refusal, a gate's result, a task's end, an error, a bot held back — is one
  plain sentence, at most one button, and **Details** for the rest: the full
  text and its evidence. The sentence keeps the fact the owner needs (what
  happened, until when, what to do); it is `botsPage.notice.<code>` where the
  card's own title (`room.notice.<code>`, the phone's words too) is no such
  sentence. With nothing to press it is a centred 13px muted line with its
  time; with a button it takes a message's place on the left as a bubble in
  `--text-sub`, the button under it, outlined so that it is no second bubble: it is
  wmux speaking, so its accessible name
  says wmux. A refusal's kind word is red, a budget's yellow, and a refusal's
  short reason stays beside it. Consecutive ones of one thread merge into one
  line: the one that matters most, whole (a refusal, what waits on the owner, a
  spent limit, else the newest), then "and N more"; a press opens them all. A change of a
  watched page in which the bot found nothing for the owner is the quietest: no
  "New", no unread, and those that follow each other, hours and days apart, are
  one line at the newest ("looked at 3 changes, nothing for you"); behind
  Details, the bot's line and the lines that changed. What the bot writes after
  its report or such a notice is as quiet, and always a line of its own, as it may be the news. A 1:1
  holds the notices of its own thread; from before 1:1 threads (and, for a lone
  bot, from the room too) those naming the bot or its task. Those of work the
  conversation started are steps of its work card (Threads), not lines.
- **Task report:** the lines about one task (reported, its gate, merged, asked,
  stopped, its worker paused or done) are one card, `BotsReportCard`, in place
  of them all; no card kind is stored for it. Its state and time, then the
  task's name, then two parts that never mix. **The worker says** is the
  worker's own text, plain: no markdown, no links, a character that does not
  show written out. **wmux checked**, on the raised fill, is what main found:
  the check with its command and commit, the changed files (counted when the
  branch is pushed, and only for the commit the report stands on; else "not
  compared", never 0), the pull request from the task's branch (named once, by its link) and its checks. A failed
  check, an earlier report's too, comes before the worker's words, except a
  question, which leads; a result about an earlier report is
  named as one. How much of its evidence is verified is the worker's claim, so
  it stands with the worker's words. A task completed without a passed check
  says so in a line of its own with the reason given, in nobody's mouth; a
  merged one does not, its state says it. Every label
  comes from the author recorded with the words, on the row and on the stored
  line; where none is recorded, nobody is named. **Folded** it is read at a glance, a done
  task in about 200px and a question in about 130px: two lines of the worker's
  words, wmux's facts in a row, one action. One **Details** opens the rest: the
  whole text, the agreed files, "done means", what the check printed, what was
  not compared, the other actions. Never behind it: a check that failed, was
  skipped or has not run, files outside the agreed ones, files added later, and
  a stop after the same failure twice. A question has its action on the card
  (Open terminal, or the bot's open question) and "Not checked yet" as a quiet
  word beside it, no box. **No state that stands still is without a next
  step:** the nearest one that works is the card's button: the open question,
  the terminal, Resume, else the bot itself ("Have the bot take it up", "Answer
  through the bot", "Have the bot get it checked"), which puts a message in the
  box after what is typed there, for the owner to send. Apply beside a failed
  check is in Details. A signed-in
  task shows counts and status only. Apply, Resume, Open terminal and the link
  are main's own; a worker's text never makes a button. The card stands where
  the task's newest result stands and moves on with the task, but not while the
  owner reads further up: it changes in place and moves when they are back at
  the end. A task main holds no more reads from its stored lines, "as of
  <date>". It adds nothing to the unread count.
- **An app's answer:** while an app is looked up for the owner, one notice says
  so ("Looking in Google Calendar") with **Stop**; it goes once the look-up
  ends. The answer is a filled card named for the app ("From Google
  Calendar"), the column's width, its text whole in the messages' type: never
  the bot's bubble, since the bot has not seen it, and never one of "3
  events". It counts as unread and is the chat's preview. Without an answer one
  line says why. The report of a routine that reads apps is the same card
  ("Morning report · from Google Calendar, Gmail"; later than its time: "for
  07:00"). One that did not come says why, with **Sign in again** (primary)
  when that is it, and **Run again** beside it.
- **Threads (owner decision 2026-10-14):** a thread other than General shows
  in the timeline as its first card (its root), with the thread's chip when its
  name says something (a PR's or an issue's reference in mono, a task's title,
  the first line of the owner's request) and, when it has replies, "N replies ·
  last 14:02" under it. The bot's newest reply in it also shows, marked "in
  thread" with the chip. The chip or that line opens the thread in a **side
  panel** beside the chat: its name and Close, the root, "N replies", the
  replies as runs, and its own composer. The other cards of the thread live in
  the panel, except a card that waits on the owner, which also stays in the
  timeline. A card about another thread's subject carries that thread's chip
  and shows in its panel. Inside the panel no row names its own thread.
  **Work handed off (owner decision 2026-10-16):** a thread the conversation
  started is one **work card** right after the message announcing it: a filled
  card, 78% of the column. First, in 13px, the delegate's 16px avatar, "Handed
  to <bot>" and the state (Working with a steady muted dot, Waiting for review,
  the needs-you dot and text, a success check and Done, Failed in red,
  Cancelled); then the work's name at 600; the delegate's newest message in two
  lines at most; and a foot: the PR or issue chip, "N steps · last 15:12" and
  Show steps ▾. It expands in place into one-line steps, then Open thread and
  Hide steps ▴; folded by default, kept for the session. Its waiting cards still
  show in the timeline. A saved workflow is the same card.
  **No internal id in the owner's view:** a task's, a request's or a routine's
  id is only in a chip's tooltip; a routine card shows its schedule (never the
  instructions the bot gave itself); a refusal its plain sentences (never the
  codes); a line main wrote names a bot without a role tag.
- **A routine that couldn't start:** its notice takes one **Run again**, the
  owner's Run now for that routine. Once the run is queued a muted "Ran again"
  stands in its place; a refusal shows main's reason in red under it. Not drawn
  while the conversation is read-only (the bots are off).
- **Web sources:** a card a bot wrote after searching the web or reading a page
  carries up to 8 of the pages, those it links first: one 13px muted line under
  the bubble, "Sources" and the first three site names as links (the page's
  title and address on hover), then "5 more", which shows the rest in place. A
  card that links none has none; when no card does, the turn's last card gets
  them. The first run, Add bot and Add team say in one muted line that new
  bots can search the web and that queries leave this computer.
- **A bot held back in its conversation:** after a turn in which a bot was
  refused something because its conversation has read outside text or signed-in
  data, one notice says a new conversation can do it, and that the bot gets the
  message again without what it read here, with one **Run it in a new
  conversation**. It sends the owner's message, photos with it; the notice then
  reads "Sent again" and takes no second press. None when a new conversation
  would be held back the same way.
- **Above the composer (owner decision 2026-12-31, replacing the working rail of
  2026-10-14):** at most one line. At rest the suggestion chips; the turn's line takes their
  place while it shows. While a message of the
  owner's waits behind a running turn, that turn has one filled line: a steady
  muted dot, "<bot> working", the elapsed time in tabular figures, its queue ("2
  queued"), then its buttons; the owner can open the same line for any turn of
  the conversation from the header. **Stop** interrupts the turn only (the
  settings page's Stop also ends its workers); the outcome is a toast. With a
  waiting message, wherever it was written, **Stop and send now** stands before
  Stop: the turn ends and the queue goes on, oldest first ("earlier ones go
  first" when something waits before the message). In the 1:1 with a Claude bot,
  while a turn the owner started can take a message, **Add now** stands before
  it: the waiting message goes into the running turn, and the line under it says
  "Added", or "Will run next" when it came too late. Not on My Hermes.
- **Stopped line (owner-approved plan 2026-12-23):** while a bot is parked, its
  1:1 says why in one 13px line above the composer, with one button. Stopped by
  an error it does not leave by itself: a steady danger dot, the reason and the
  fix as the primary (the engine error's own: Log in to Claude, Install Claude
  Code, Open settings, Fix), else Resume. A fix that only opens something gives
  way to Resume once opened; after a Log in opened here, wmux resumes the bot by
  itself once it sees the sign-in land (the default Claude sign-in only).
  Resting (paused by the owner, at the usage limit until a time, out of turns):
  muted, no dot, Resume as a plain pill. The words are one source with the
  Needs you home and the settings page. Not drawn while the bots, or this bot,
  are off.
- **Max calls per task (2026-12-11):** in the connection dialog, a remote
  HTTP connection that sends no key (no key, no Authorization or Cookie header: one
  that runs on a sign-in, whose calls go through wmux) has one stacked field
  after Tools, "Max calls per task": a 120px number input (1–10000) whose
  placeholder reads "No limit" (empty saves none), with one muted hint line,
  "Counts calls through this signed-in connection, per task." A local or keyed
  connection shows no such field: wmux does not see its calls. A capped
  connection that is not signed in when a bot task starts is refused for
  that task ("…which wmux counts only once it is signed in…"), never run
  uncounted.
- **Connection calls line (2026-12-11):** a task with a capped connection
  shows one muted 11px line per place its facts show — the worker tree's
  row, the rail's task row (after " · ") and its work item's row: "image-gen:
  12/20 calls", then "image-gen: limit reached (20 calls)" once a call was
  refused. No colour: it is a record, not a warning.
- **Reported PR checks line (2026-12-13):** a bot task whose report named
  a PR shows, on its worker tree row, one muted 11px line with main's own
  reading of that PR's checks after the report: "PR #42: checks passed",
  "checks running", "checks failed: lint, unit", "no checks", "checks did
  not settle" (still running after 2 h, or wmux quit while it watched) or
  "closed before its checks settled"; several PRs join with " · ". No
  colour: a failing one is also an Inbox to-do. Fleet shows no such line:
  no task-ledger fact reaches a Fleet row.
- **Look around (2026-12-07):** a bot that looks around on a schedule
  (shared/botLookAround.ts) shows it in two places, both in the existing
  grammar. On its settings page, under What it can do:
  the switch "Look around and suggest next steps", its line that it only reads
  and what a look costs (a
  bot that cannot look shows why there, and its switch is disabled
  while off — one that is on can still be turned off); when
  on, the line starts with the interval, and Details has How often (a native Select) with "Weekdays only", Look for (a 2-row
  TextArea, saved on blur), and Last looked (one sub-text line: time,
  how long, how many, "· next <time>" muted) with a secondary Look now,
  which reads "Looking…" and is disabled while a look runs. In the bot's
  chat, one row of **suggestion chips** above the composer: 36px,
  `--bots-fill`, no outline, the newest first, the row scrolling sideways, a fade at its end. A
  chip puts the ask in the message box unsent, and while its words are there
  one muted line under the composer says it came from a suggestion. One with a
  scan warning wears the caution mark, which says it. **See all** at the row's
  end opens every suggestion in the panel beside the chat, a filled card each:
  title, why, the link in muted mono, the warning, Start (as the chip) and
  Dismiss. A running look with no suggestion yet is one muted line; none and no
  look running, nothing.
- **Worker panel:** a worker row in the list (and a Resume that started,
  or a notification about a bot's worker opened while the page is up)
  shows the worker's terminal in a panel beside the chat, on the Bots page,
  and never switches the active workspace (owner decision 2026-10-14). In the
  44px header the panel's tabs, Terminal (Workers with only
  tasks), To-dos, Files, Activity: 14px at 600 in `--text-sub`, no track, the
  chosen one a filled pill in `--text-main` (a group chat's: the word Terminal),
  and Close. Under it, the rest scrolling by itself in 42%
  of the height, so nothing it says resizes the terminal,
  its end faded over 24px, then a hairline and 8px before the terminal: the worker's name at 600 over its state (the
  needs-you text while it waits) with a `⋯` menu (Open in Workspaces, Resume for
  an ended task that can resume, Stop worker); what it does now on a filled
  card, "Now · 7 steps, 1:58" over the words at 600; its newest four steps with
  checks, the running one at 600 with a steady dot, the same kind in a row on
  one line, Show more for the rest (a transcript holds no time per step, so only
  the whole has one); what it was asked, open, on a fill of its own; then the
  chat's work with no terminal on the screen, a filled row each: a task waiting
  for a slot, being started, or open with a stopped worker, with **Resume**, and
  in a group chat its other workers with Open. Then the terminal, live and typed
  into in place. A running worker's row in the list carries what it does now and
  the count as one 11px muted line. A command shows its program ("npm test",
  "git commit" for a known few) and never its arguments; a task with a signed-in
  connection shows no names at all. The header's Terminal opens the worker shown
  last in the chat, else one that waits, else a running one; Ctrl+Shift+T (⌘⇧T)
  does the same, and is the page's key only while the open chat has the button:
  anywhere else it is no shortcut. With only tasks and no terminal the
  panel holds those rows alone.
  The panel only views the worker: the pane's tab strip and its split,
  browser and zoom controls stay on Workspaces. A side panel and the chat
  share the area right of the list across the 6px drag handle on their seam
  (also arrow keys when focused): the panel is 400px until it is dragged, then up to 75%,
  never under 320px, the chat never under 360px; the share is kept per
  window. A drag moves a guide and applies the width on release, so the
  terminal is resized once. A bot worker's launch line clears the screen
  before it runs, so the panel starts at the agent's own screen. Under a 720px chat area the panel covers the chat until Close.
  One side panel at a time: a worker's, a thread's, or the bot's Work or
  Files.
  A bot's answer may hold a link to an earlier message (`[2 Dec](…)`): accent
  blue and underlined like a web link, tooltip "Open message". A click leads to
  the message: it scrolls into view in its chat, another chat opening first
  where it stands there, and its bubble (a line without one: the line) takes a
  deeper neutral fill, 18% of `--text-main`, for two seconds (no state
  colour). One in a thread of work opens that thread in the side panel, at the
  message. One older than what the chat has loaded opens in the side panel:
  44px header "Earlier message" with its date and time muted after it, and
  Close; the message with up to five before and after it in its thread, drawn
  as in the chat, to read only, with no message box. One no longer kept is one
  quiet toast. Such a link is one in a bot's words in the Bots page only;
  anywhere else its label stands as text.
  A file a bot attached opens in that side panel from its chip (44px header:
  the name, "· its size", Save a copy, Close). An HTML file opens as Preview,
  the same Preview / Code control in the header before Save a copy, the page
  sandboxed on white with the links-off line under it; past the panel's text
  size it is its source only, with no control.
  Another conversation closes it. The worker's terminal has one mount:
  while the panel shows it, Workspaces does not. A worker that also holds a
  browser or an editor stays on Workspaces (their state would not survive
  the move): the panel says so in one muted line, with Open in Workspaces
  (secondary).
- **Work (2026-12-09):** what a bot took on — its work items — shows in
  its 1:1's side panel, the **To-dos** tab, the one the header's panel
  button opens first. The items are a grouped
  list, never columns: **Needs you**, **In progress**, **Waiting**,
  **Planned**, then the folded **Snoozed**, **Stale** and **Closed** (done
  and cancelled). A group header is 12px/500 `--text-sub` with its count
  muted; a folded one is a chevron toggle. An item sits in one group only:
  closed in Closed, snoozed in Snoozed, then an In progress or Planned
  item whose worker's
  pane waits (its task's worker at a usage limit or on its provider, read
  from the panes' own state, never stored) in Waiting, stale in Stale,
  else by status;
  empty groups are not drawn. Each group shows five rows, then a muted
  "Show N more". A row is the title in 13px. In a status group a second
  11px muted line shows only what the group name doesn't say: what a
  Waiting row waits on, or for a held worker "usage limit until <clock>"
  ("usage limit" before a reset is known) or "provider"; its detail reads
  "Waiting · …" the same way. It returns to its group when the pane's wait
  ends. In the folded groups, which mix states, the line
  is the status word, "· what it waits on", and on a stale row "· No
  change in N days", the days it has sat (stale after 5, 15 for Planned).
  Colour sits on the status word only (Needs you in the needs-you text,
  Done green, the rest muted); no row fill but hover. The Stale header carries a muted **Cancel all stale**, which asks
  in place (InlineConfirm) before it cancels them in one move. A row opens
  its **detail in the panel's place** (a back chevron in the header, the
  item's number beside it, returns to the list with its folds as they
  were): the title in 14px/500, the status line, the links (a raised
  question as a link that opens its card — its thread in this panel, or
  the card in the chat when it was asked in the 1:1; a task as "PR #12 ·
  merged"; a link whose target is gone in muted text), Done when and Note
  under 11px muted labels, then **Cancel item** and **Snooze** as muted
  text buttons, the history newest first ("You · Commented", "<bot> ·
  Added", in 12px with muted times), and a comment box over a `--stroke`
  hairline whose Send (the panel's one primary) posts the owner's words
  to the bot's 1:1. Snooze uses the Worktrees grammar — 1 hour, 1 day, 1
  week, Until it changes, replacing the actions in place — and the
  inbox's own mark, so it is offered only on an item the inbox lists
  (waiting or stale); a snoozed one shows Unsnooze. A move refused because
  the item changed meanwhile reads the list again and says so in one
  muted line. Read on open and on every bot event.
- **What was asked (2026-12-25):** on top of a bot worker's panel, above
  the line that says what it does now, one folded 11px muted toggle, **What
  was asked** (**What was asked at the start** once the bot wrote to the
  worker again). Open: the bot's own words as plain text, 12px `--text-sub`,
  at most 200px high with a scroll of its own; a muted last line says when
  they were cut. Nothing kept, no line. Not on the phone.
- **Files (2026-12-25):** what a bot made, in one list in the same side
  panel, its **Files** tab (an item's detail and a file keep their Back and
  title in the tabs' place). A removed bot has Files alone. Under the head a 28px filter (name or
  folder), then groups: Today, Yesterday, Last 7 days, then by month (12px/500
  `--text-sub`, no counts). A row: the file glyph, the name in 13px, the size
  muted at the right; under it in 11px muted where it is ("In the chat", "In a
  group chat", "In its folder", "In <folder>", "Report") and when. A
  routine's report that is a message shows under its routine's name. A row
  opens the file in the panel's place with a back chevron; a file of the
  bot's folder has **Show in folder** where a message's file has Save a copy.
  A last muted line says how far back it goes. No count or dot on either
  button: nothing here waits for the owner. Not on the phone.
- **Activity (2026-12-25):** the third part of that control: what the bot did
  in the last 30 days, from records wmux keeps anyway. Under the head one
  28px line, **Went out** with a switch, then the groups of Files. A row is
  one plain sentence in 13px ("Finished: <task>", "Merged #12", "Made
  report.md") over its 11px muted detail and time; no glyph, no status
  colour. It leads to the page on GitHub, the task's thread, the file or the
  routines' settings; one with nowhere to go is text without a hover fill.
  Three or more files, key uses or runs of one routine in a row fold into
  one with a chevron. With **Went out** on, one muted line stands above the
  rows: "wmux posted or published nothing for this bot in the last 30 days"
  when there is no row, and at most one reason, the strongest, why wmux
  cannot tell more; with a gap in its records only the gap. Never a warning
  per row. Not for a removed bot, not on the phone.
- **Work items in the chat (owner decision 2026-12-22):** the bot's 1:1 also
  shows what it took on, each item at the time the bot added it, drawn as the
  item stands now, so a change updates it in place. Items with nothing between
  them are one `GroupCard`: "2 to-dos" with **See all** (the Work panel), then a
  row each: an icon tile (a success check once done), the title at 600, and one
  13px line — the state (Needs you in the needs-you text; Planned goes unsaid
  when there is a note, and is in the accessible name), then what a Waiting
  item waits on ("usage limit until <clock>", "provider") or the bot's note. A
  row opens the item's detail in the Work panel; its tooltip says when it
  changed. Under it, only when there are any: its pull requests (the PR chip
  with its state in words) and **See the question** (the card in the chat, or
  its thread in the side panel; a card not read yet opens the detail). Every
  open item shows; a closed one only when it was added within the history the
  chat has read. New ones count in the "N new" pill. A group chat shows none.
- **Empty 1:1:** "Start your chat with <name>", the bot's job in one muted line,
  and three first messages as pills (without a repository they speak of its
  files, not of issues) that fill the composer; they never send by themselves.
- **Composer:** one filled pill at the foot, 52px high, 26px round, no outline
  (`--line-strong` ring, 2px, while focused; 20px round once it grows past a line): "+" on the left, the text, the muted
  dictation mic (see Dictation under Component Rules) and the round 36px primary
  send, which stays Send while a turn runs. "+" is a menu: Attach photos (a
  PNG/JPEG picker), first messages to put in the box (in a 1:1 also one that
  asks the bot to save how it did something as a skill) and, in a group, the
  bots to address. The box shows "Send a message" ("Reply in thread" in a
  thread); its accessible name says to whom. Photos (owner decision 2026-10-18)
  are chips above the pill (thumbnail, name, × or Backspace at the start of the
  box removes it), from the menu, a paste or a drop on the page, at most four;
  a refused one says why in the status line; a photo alone may be sent. The
  sent message shows them as thumbnails above its words; a click opens one.
  A 1:1 message is addressed to that bot alone. A group's goes to every bot of
  the group, or, in a group with a coordinator that is on and not paused, to
  that coordinator (and any bot waiting on the owner's answer in that thread),
  unless bots are picked: the **recipients control** above the pill, a chip "To:
  everyone ▾" ("To: <lead> ▾", "To: <names>" in the `--selection-emphasis` fill
  once picked) that opens a checkbox per bot; the picks reset after each send.
  An `@` and a group bot's name anywhere in the message ticks that bot; an `@`
  naming no bot is plain text (owner decision 2026-10-15). Typing `@` and the
  start of a name lists the matching bots over the box, the caret staying in it:
  the arrows move, Enter, Tab or a click puts `@Name ` in, Escape closes. A bot
  that is off says so under the box and sends nothing. While approval requests
  wait in the conversation, an "Approve N pending" chip sits above the box; like
  the owner's typed "ok" it approves only a merge or a close; a comment, a new
  issue or a request that started from outside text is approved on its own card.
- **Handed panes (2026-12-09, PR-17b):** a "Handed panes" row on the bot's
  settings page, under What it can do while the bot holds one (its line says so
  when it can type there), else under Advanced. It opens to
  one line per pane handed to the bot (`#tag · workspace`, the hand
  word, a muted "until 15:00", a ghost Take back on the right), then a
  secondary "Take back all". With none, one muted line: "None. Hand a pane
  from its tab menu."
- **Who can ask (pending owner approval, 2026-12-07):** a row of
  the bot settings page, under What it can do; its value is the mode and its
  line who that is (Bot settings page, above). It opens to a `SegmentedControl` (hugging its options, not
  the row's width) that picks one of three: Trusted authors (the default: the
  owner, Settings › Factory's trusted authors and the people listed here,
  on triggers that ask for a trusted author), Only me, and These people
  (the owner and the people listed here, on every trigger). One 12px
  `--text-sub` line under it says what the picked mode means. The people
  the mode reads are one grouped list (8px radius, `--line` hairlines
  between rows): the forge identity (12px mono) over a muted 11px line,
  "on <repo>", or "on <repo>, which is not this bot's repository now: it
  matches nothing" for a grant made before the bot moved, with a ghost
  Remove. Under it, an Input ("Login on <host>") and a secondary Add, and,
  in These people, a ghost "Copy the trusted authors". One muted 11px
  notes line closes the group: Save asks first when it lets someone new in;
  guests are set in their own conversations; bots it hands work to wake
  even when set to Only me. Without a repository only the control stays,
  over one line: issues and pull requests can ask it once one is
  connected. A bot whose engine cannot hold its tools back
  (or the owner's own Hermes) shows one muted line saying so, keeps Trusted
  authors and Only me, and offers no add field. Part of the page's draft:
  the footer's Save sends it. A Save that lets anyone new ask opens the
  grant confirm (below) before anything is written: people added for the
  bot's repository, a move to Trusted authors while that list has anyone
  on it, or a repository change while grants for another repository are
  listed. Allow re-checks that list and asks again if it changed.
- **Access request card (pending owner approval, 2026-12-07):** wmux's own
  card in a bot's 1:1, kind `access_request`, written when people whose
  issues or PRs the bot did not take (they are not on its Who can ask)
  asked it. Unlike wmux's other system cards it is not folded into a
  one-line notice: it is a message bubble named "wmux", with the kind word
  "Access request" and the title "People asked <bot> to work". Its rows
  (hairlines between) are read from main's requests, never from the card's
  text: the identity, "opened" and `repo#n` as an underlined link, then a
  muted 11px "Asked N times · last <time>" (or "Asked once · <time>"),
  then, while open, three secondary buttons — Deny, Not now, Allow… — with
  no primary on the card; Allow… opens the grant confirm, whose Allow is
  the one primary. A closed row replaces its buttons with one muted 12px
  line (Allowed / Denied: their asks here stay quiet for 30 days / Not now
  / Expired / Closed). A bot that cannot take a grant shows Deny and Not
  now and one muted line saying why. Requests that come within the hour of
  the bot's last card join it (opening it again if every row was answered);
  a new card comes at most once an hour per bot, six an hour in all. The
  card's body is the phone's read-only line and is not drawn on the
  desktop. Bots never read these cards.
- **Folder change card (pending owner approval, 2026-12-25):** wmux's own
  card in a bot's 1:1, kind `folder_change`, for new files and moves the bot
  proposes in the owner's connected folders. Like the access request card it is
  a message bubble named "wmux", and everything under its title comes from the
  change main holds. In this order: when outside text or a routine was
  involved, one main-text line that says which; a main-text line that counts
  the steps a double click runs and those that look like something already
  there, if any; the steps, grouped by the folder
  they go to (its whole path in 11px mono, `~` for the home folder, "new folder" in words), at most
  320px high and scrolled inside; the bot's reason in quotes, muted, called the
  bot's words. A step is the file's name in 12px mono, wrapped and never cut,
  with what does not show in it written out ([U+202E]), then one muted 11px
  line (new or moved from where, its old name, its ending, its size), a
  main-text 11px line each when a double click runs it and when its name looks
  like one already there, and a muted one when it holds outside text. "Show in folder" is the only
  link; nothing opens a file. While it waits: Deny (secondary) and Approve
  (the one primary). Stopped part way: why, in red, under the file where
  it stopped, and one red line that names it (or says why, where it is about no
  file), Put back and Finish (secondary). Done: "Done" in `--accent-green`, Undo (secondary) with
  one muted line on what Undo does and until when. Files for the Trash stand
  last, grouped by the folder they are in with "to the Trash" in words beside
  it, and are counted first in the main-text line above the steps; they have no
  colour or icon of their own. In a synced or shared folder one main-text line
  says that they go for the others too. Where wmux may not look
  into the Trash, one muted line above Undo says so for all of them, and a
  ghost button beside Undo deletes the copies kept for it, with their size.
  Colour carries the state only. What has no card any more (of a removed bot, or a record that cannot
  be read) is a stacked row in Settings › Bots, there only while there is one.
- **Grant confirm (pending owner approval, 2026-12-07):** the connection
  tick's quiet alert dialog shape (480px): title "Let <identity> wake
  <bot>?", one muted tier line under it ("This reaches far: its workers
  can be given your stored keys." or "Its workers get no stored keys
  today."), then one grouped row per thing such a turn can do — the
  repository it is tied to; no commands or file edits in those turns, and
  none in the owner's own turns with that bot until a new conversation;
  workers and stored keys and key-based connections, with counts; public
  actions needing approval every time; handing work to the owner's other
  bots, in any workspace; and, for a bot set to Only me, that it switches.
  Where the tier is high, "To narrow what it reaches" and a short list,
  with a ghost "Open bot settings". Cancel (secondary, focused) and Allow
  (primary). Words only, no tone colour. If keys or connections changed
  while it was open, Allow shows the new rows and asks again.
- **A bot's acts on its approval card (2026-10-25):** besides a merge, wmux
  carries out an approved comment (on a PR or an issue), a new issue, an
  issue close, a PR close without merging (`pr_close`), and a release (its
  card: the 2026-10-26 row in the decisions table). The card's body is the
  bot's one line, then one plain
  sentence of what Approve does, as whom and when ("Approve to post this
  comment on PR #12 as @login, 10 s after you approve (Undo until then). It
  is public and stays under your name…"; "…close issue #3 as completed…";
  "…close PR #12 without merging… It can be reopened; its branch stays."),
  then the target's title as GitHub has it ("PR #12 on GitHub:") in a
  `text` code block, then each piece of text the act publishes in its own
  `wmux-payload` code block, whole: a comment's body, or a new issue's title
  then its body, each body ending in wmux's marker line, which the card
  shows and GitHub does not. A text that would not fit the card is refused
  to the bot, never cut. When the bot's conversation holds a signed-in
  task's data, one more plain line asks the owner to check the text shares
  none of it. The code blocks are the chat's own (Copy, the 320px cap), with
  long lines wrapped; nothing is tinted. On the computer, the buttons of every approval
  card (the chip too) are off for 1.5 s after it came or
  changed, a click counts where they stood still for half a second, and
  Approve waits, with one muted 11px line, until each part the owner can
  scroll or open was seen to its end (`Room/steadyPress.ts`); the chip counts
  only the requests whose card has nothing left to read. No button takes the focus. A comment or a new issue has Approve / Deny only, and
  only these card buttons (desktop or phone) approve it: typed words and
  the chip do not, and an approval carries the card's payload hash, so a
  phone that cannot show the text answers "Approve on the desktop". Once
  approved, the answers row reads, in 12px `--text-sub`: "Doing it in
  {n}s" with Undo (secondary) while the window runs, then "Doing it…", or
  "Checking whether it went through…" while wmux reads GitHub after an
  interrupted try; then "Done" in `--accent-green` (an outcome card links
  the comment or issue) or "Not done: <why, in words>" in
  `--accent-red`. Colour carries the state only: no wash, no tinted card.
- **A key that asks first, on its approval card (2026-12-25):** the card
  is titled with the bot's name and names the keys (mono), any other keys the
  task gets without asking ("Also gets"), the kind of worker in words, each
  connection the task gets with the address or program it leads to, and the
  tasks, under one line that marks them as the bot's words. While the card
  waits, each task's whole text is open under its title as plain text in a
  bordered box (12 lines, then it scrolls, with "More lines below: n" under
  it); a text button folds it, and an answered card starts folded. Nothing is
  cut, and a text that could not be shown whole is refused to the bot instead.
  Two muted 11px lines sit right above the buttons: that the bot can send its
  running worker more messages and resume it, and, when it had read outside
  text, that it did. Deny and **Allow once**; no Always allow. A question
  that can no longer be answered (keys locked, the key removed, a connection
  changed, wmux restarted) loses its buttons and says why in one muted line.
  The same card asks before a bot whose conversation has read both outside
  text and a connected folder starts a worker, writes to one, or resumes one
  with words ("Let Desk start this task?"): no key line, the repository when
  there is one, and right above the buttons one muted line that says the text
  goes to a worker that can use the web and names the folders; a second one
  before it when the repository lies in a connected folder. With a key that
  asks as well it stays one card. No warning colour.
  When the bot has not read the folder in this conversation and only remembers
  something from it, the line says that instead, and ends in the underlined
  "Open its memory", which opens the bot's settings at Memory; the question
  stays open.
  The same card asks when a bot's message adds files to a task whose list the
  owner read on a card ("Let Desk add files to what this task may change?"):
  right above the buttons one muted line names the files the yes adds.
- **Bots off (owner decision 2026-10-15):** the page and its rail item
  exist only while the bots are on. They are turned on in Settings › Bots
  (the "Bots on" switch, whose description says it adds Bots to the
  sidebar); the rail item appears at once and Settings stays open. Turned
  off while the page is open (in Settings, or Turn bots off in the plan
  consent), the page leaves for Workspaces and the item goes. One wording
  for the switch everywhere — "Bots on" in Settings, "Bots are off" and
  "Turn bots on" (ko: 봇 켜기 / 봇이 꺼져 있어요). Should the page still
  meet the bots off for a moment, it is read-only (the composer says why
  and sends nothing) under a notice row on the header band's
  `--selection-subtle` fill: "Bots are off", one muted line, and Turn bots
  on (the primary; it writes the same setting Settings does).
- **Add bot (2026-10-13):** a name is all a bot needs. The form: workspace,
  name (required), picture, "Start from" template chips (the composer's
  chip style; one pressed at most) that prefill the job — a chip replaces
  only its own prefill, never words the owner typed — the job (an optional
  plain textarea), then **where it works**: "Works in" and its own folder
  on a mono line (`~/wmux/bots/Ada`, following the name as it is typed;
  Add team: "A folder of its own in" and the place), and under it what it
  is given besides, one line each. The code repository is such an extra:
  "Code repository owner/repo" with Change and None (inherited, suggested,
  or a picked folder; None works on no repository), never attached
  silently, or one button, "Connect a code repository (optional)…", with a
  muted hint that it is only for work on code. A
  workspace's repository is asked once (owner decision 2026-10-25): the
  suggestion reads the folder the workspace was opened on, and only a
  workspace opened on no folder falls back to its panes' folders; while
  main is still answering the line reads "Checking the workspace's
  folder…" and Add, Add team and the first-run Start wait, for ten seconds
  at most; when main cannot be asked (one red line) or does not answer in
  time (one muted line) Add makes the bot without a repository and
  remembers nothing. A folder the owner did not pick is never judged: when
  the workspace's holds no usable repository, only the button shows. A
  picked folder is checked when it is picked; one that does not fit gets
  one muted line saying so, what a repository is for and that the bot
  works without one (a folder with no origin remote a bot
  can push to: one plain line, then Copy command — `git remote add origin
  <address>`, or `set-url` when origin is set but names no host; a copy the
  clipboard refused shows the command to select instead of Copied — Check
  again, which asks main for the folder once more, and Show details, which
  holds main's full reason with the folder's path), and an add from there remembers
  nothing; None is
  remembered for the workspace (only the button shows), so later adds and Add team do not ask
  again. The workspace's repository is checked again before every new bot
  takes it: one no bot holds is offered with Change and forgotten when it
  no longer resolves to the same repository (a picked folder replaces it);
  one its bots hold that no longer works refuses the add in one line
  ("The workspace's repository folder no longer works (…); change it in a
  bot's settings."), and no bot is re-pointed. Removing the workspace
  forgets it. A folder picked, or None pressed, is for the workspace
  chosen then: choosing another workspace starts from its own
  suggestion. Whenever the workspace gets a repository (Add
  bot, Add team, the first run, a settings page's Change) its bots without one
  take it. No role
  picker. In Settings › Bots, Add is there whether the bots are on or off;
  while they are off it asks once in place ("Bots are off. Adding <name>
  turns bots on.", Turn bots on and add). A
  disabled Add says why in one muted line (no name, an invalid name, no
  workspace). After Add the new bot's chat opens at once with "Starting
  <name>…" until its greeting arrives. The new bot greets the owner and asks
  what to do, with choices, in its 1:1 (the question main marks as the
  bot's greeting); no group shows it, and no group draws a "joined" line.
  A bot's `job_changed` card carries
  Undo (secondary). **Add team** (`+` › Add team, the form with only the
  workspace and the repository and Add team as its primary, or a ghost
  button beside Cancel in Add bot, while the chosen workspace misses one
  of the team's roles; owner decision 2026-10-21) adds the team's bots that
  workspace does not have yet, at once, to that workspace and repository —
  the lead (a coordinator) first, then research, developer, issues and
  reviewer, named in the owner's language ("Developer 2" when a bot there
  has the name) — with no name field needed. The form says in one line what
  it adds and which roles are already there ("This workspace already has
  the whole team." with Add team off); a toast names them after. Only a lead
  made here greets, in its 1:1, and its chat opens; else the lead it had
  opens. Its tooltip names the five and says the owner talks to the lead. Add
  team makes the bots only, never a group (owner decision 2026-10-15):
  then one notice under the list header, on the `--selection-subtle` fill,
  says the team was added (that line and its × on the first row) and offers
  **Make a group chat with this team** on its own row below
  ("이 팀으로 그룹 채팅 만들기", secondary; × dismisses it), which opens New
  group chat filled in — the workspace's name and the five ticked.
- **First run (owner decision 2026-10-14):** with no bot yet the page is
  one centred panel: "Name your first bot", one muted line (it works in
  <the current workspace>, greets you and asks what to do), a name field
  and Start (the primary). The page is reached with the bots on, so Start
  adds the bot to the current workspace and opens its 1:1, where its
  greeting arrives. When the Claude engine cannot sign in the panel says why in
  one line and offers Log in to Claude (and Check again); Start waits until
  it can. With Bots set to a Claude API key (Settings › Bots) no sign-in is
  asked for: a usable saved key is enough, and without one the line says so
  over the key field, with Open settings (Settings › Bots) second. Beside Log
  in to Claude, Use an API key opens the same password field in the panel: the
  key is checked, saved unless the API refuses it, then bots switch to it; one line says the usage is
  billed to it and that workers still use this computer's Claude Code
  sign-in, so with that signed out Log in to Claude stays as a link. A saved
  key is offered by its last four characters; with no encrypted storage the
  field is off and says why. With Claude Code missing the panel holds the
  first-run wizard's install card for Claude (the exact line, a confirm step,
  a visible terminal tab). The install and the sign-in open their tab in
  Workspaces under a notice with Back to Bots, and the typed name is kept. A build that cannot tell never blocks Start. On Windows, when
  Claude Code is not installed but the WSL distro wmux opens finds a
  `claude`, one muted line under that panel says it was found in WSL
  (<distro>) and that Bots need the Windows version. With WSL as the
  default shell, one muted line (here, and under the list header once bots
  exist) says workers run in WSL (<distro>) and use the Claude Code signed
  in there. When both apply on this screen they are one line: found in WSL
  (<distro>), Bots also need it installed on Windows, and their workers
  will then use the one in WSL. Under it Add
  bot's lines: where it works, then the repository, with its Checking state
  and its reason line;
  then one muted line of text links: **Add a team (lead + 4 roles)**, which
  does the same for the five-bot team (no name to type), opens the lead's
  chat and offers the group chat row (Add bot, above), and Start from a
  recipe…. Start is the only button beside the name, so the card leads
  with one action; Start and Add a team wait while the repository line
  checks.

### Fleet

One attention list with a detail area under it — see "Fleet page" after the
Decisions Log for the full contract.

A card whose pane is handed to a bot adds, in its context line after the
lease word, the hand word (avatar, "Watching" or "Typing") and the bot's
name (2026-12-09, PR-17b).

### Schedules

A 300px list beside a main pane. The list: the title, New schedule, a filter,
then one row per schedule (its name over a muted `next run · schedule` line;
turned-off schedules dimmed). The main pane shows the selected schedule,
the composer, or — with nothing selected — "Schedule a task" and seven
templates that open the composer filled in: six development ones (repo
briefing, nightly tests, dependency audit, flaky tests, changelog draft, issue
triage) and "Publish through the browser". That one also fills Claude, Scoped
and the wmux browser tools a publishing run needs (open, navigate, tabs,
snapshot, screenshot, click, type, fill, press key, select, scroll, wait, file
upload, dialog; never page script, cookies, storage or network), and opens
with More options shown and the browser identity picker focused, a muted
"Pick a browser identity so the run uses your logged-in profile." under it
until one is picked. Nothing is picked or granted for the user; saving asks
as always.

- **Composer = one prompt box.** The name follows the prompt's first line
  until it is typed over. A row of chips under the box sets the schedule
  (daily, weekdays, weekly or picked days, and a time), the folder (the
  current workspace's by default) and the agent and account, each in a small
  popover. Permission, model, effort, the missed-run window and the response
  limit sit behind More options at their defaults. Under the permission, a
  Claude run in Auto or Bypass with no browser identity gets one muted line,
  "Browser tools are not included in Auto." (or Bypass): those runs start
  without wmux's tools. One primary action (Create, Save or Turn on) and
  Cancel; a problem shows under the part it is about.
- **Missed while asleep:** after the computer slept through scheduled runs,
  one notice under the list header on the `--selection-subtle` fill: "N runs
  missed while asleep", a muted line that Run now starts each schedule once,
  then Run now (secondary) and Skip (ghost) on their own row. Either answers
  it; until then the sidebar's Schedules row counts it once as needs you.
- **Detail:** the name, the on/off switch, the next run, Run now and Edit,
  then the run history (status dot, start, duration, result, Open for a live
  run). Dividers are `--stroke` hairlines. A run whose browser calls used the
  shared default Chrome profile because nothing was bound carries one
  `ui-note` line under its row: "Ran in the shared default Chrome profile".
- **Bot routines:** under the schedules, a muted "Bot routines" heading and
  one row per routine a bot keeps for itself (its title over a muted
  `bot · schedule · next run` line; a paused one dimmed, with why). The line is
  cut at its end, so a state that needs the owner (paused, cannot be read)
  stands first in it, and the address of a web page last. One that
  runs monthly says its day, and for a day not every month has, that the last
  day stands in for it. Routines a newer wmux made are not listed: one muted
  line under the rows says how many are kept. When the file of the monthly ones
  cannot be read, a red line there says that none of them runs. As soon as
  a bot has a connected folder, a row above them, "When new files come" (the
  New schedule row's look), opens a form in the main pane for a routine that
  new files start: the bot, one of its connected folders, file endings
  (optional), what the bot should do, the name (it follows the first line),
  one `ui-note` sentence of what such a run may do, Cancel and Create. Under it,
  as soon as a bot is on Claude, "When a web page changes" opens the same form
  for a page: the bot, the address of the page, "Tell me about" (anything new,
  changes in one section, certain words appearing or disappearing; the last three
  ask for the words), how often to look, what the bot should do, the name; its
  sentence on what a run may do says too that the bot tells them in the 1:1.
  Its words name what the owner gets, never how it is watched. A bot that may not search the web says
  so under its name with "Open its settings" (secondary, small), and Create is
  off until it may. The section is not drawn with neither a routine nor such a
  bot. A row selects like a schedule row, and the main pane
  shows the routine in the Detail grammar: its title, the muted
  `bot · schedule · state` line, then Run now (secondary; an active routine
  only), Pause or Resume (ghost) and Delete (ghost). Under them, "What the
  bot is told" with its prompt, and one `ui-note` line saying the bot keeps
  it and the owner can run, pause or delete it here. A bot still sets and
  changes them in chat; one the owner made in the form has Edit (ghost). A
  routine that new files start has no Run now, but a "New files" part above
  what the bot is told: why its folder cannot be read now (an error line, only
  while it lasts), how many files wait, how many came while wmux was not
  watching with "Start with them" (secondary, small) beside it, and the
  sentence of what a run may do. One that a changed page starts has **Look
  now** for Run now, and a "Web page" part: its address, why it cannot be read
  or is not watched (an error line, only while it lasts), what waits, what is
  remembered (how many lines, the lines of the part as plain text in the run
  output's block, or whether the words are there), that only the first part of
  a long page is read, when it was read and is next looked at, the newest
  changes in which the bot found nothing for the owner (when, and its one line),
  and what a run may do. Delete opens the same alertdialog as a schedule's:
  "Delete this routine?", one line that only that routine is removed and
  the bot is not changed, Cancel and Delete (danger). A refused action is an
  error toast with the reason; Run now that was queued says "Routine
  started". A bot's profile lists its own as muted text links that open
  Schedules with that routine selected (an unsaved profile asks first, as
  any leave does).

### Remote

One page, Tailnet first, filling the sheet with 28px sides
(14px under a 640px sheet). It is the one place PCs are connected, seen and
removed, whatever carries them (A2A, a workspace share, a LAN PIN);
Settings › LAN keeps only the listener switches. Top to bottom:

- **Header:** the 16px title, then one muted line that sums it up
  (`2 of 3 PCs connected · 1 of 1 phones connected`, or `Nothing connected
  yet`; never orange). On the right, LAN messages (only while some wait),
  **Connect a PC…** and **Pair a phone…** (both secondary).
- **This computer — one line** on a `--selection-subtle` band: this PC's
  name, phone access (`off` / this computer only / local network / Tailnet),
  the A2A state, worded for people as PC messages (`PC messages on ·
  port 45660`, `PC messages: port 45660 in use`,
  `PC messages: port 45660 unavailable` for a port Windows reserves or
  refuses, `PC messages: no firewall rule for port 45660`, another listener
  error, or `PC messages off`; never "not reachable", which the host cannot
  know; the UI never says "A2A") and a
  **Details** toggle. **⚙ Phone access settings…** (a gear icon, not a
  glyph in the label) always sits on the line and opens settings only:
  sharing and Stop, this computer's input, conversation access, upload,
  the transports and Advanced, Open here; nothing that pairs. Pairing a
  phone is the **Pair a phone** dialog (owner decision 2026-11-18), one
  modal mounted once for the app and opened from Pair a phone… in the
  header, a ghost **+ Pair a phone** on the Phones heading and in the empty
  state, and the sidebar's Remote menu. One screen, top to bottom: a
  readiness line (Ready, Already shared over HTTPS, or the problem with
  its one fix and Check again on that line; sharing without HTTPS points at
  Phone access settings' Stop instead of restarting it), the name
  (prefilled, unique), what the phone may do — View only (the default) or
  Can type, one line under it — and, when Can type would let other devices
  type too, that notice with its confirm checkbox in place; then a folded
  "What a paired phone can see"; Cancel and **Pair** (the primary). Can
  type raises this computer's input (never lowers it) after re-reading the
  server at the click; the upload grant is never touched. Pair turns into
  the QR, the code, New code and Copy link with the chosen access, and its
  only action is Cancel the pairing in progress; then "“Name” is connected
  · View only", a line that its access is changed on its Phones row, Pair
  another phone and **Done**. Every way the dialog closes before a phone
  arrives (×, Escape, cancel) burns the code and puts back any input it
  raised.
  Details unfolds in place: the phone
  address without its token (copy), whether input is allowed,
  the PC messages port and the full security code (the certificate fingerprint;
  plain mono values; the code wraps anywhere, copy), and while A2A listens
  a **Firewall** line: what the last check said ("Allowed on private
  networks · TCP 45660", with "Another PC reached this one at 14:02" once
  one has; "Not checked" before any check; "Could not read the firewall
  settings" after a failed one; never a bare dash), and in the actions
  column a ghost **Check firewall**, always, plus a ghost **Remove** for
  wmux's own rule. Connecting another computer starts from Connect a PC…,
  by A2A or as a workspace share. Connect a PC's invite tab carries **Also
  let it see this PC's workspaces** (off by default, offered only while
  phone access answers over HTTPS): ticked, the copy holds the invite and a
  view-only pairing link on a second line, and the other PC's one paste
  connects both.
- **Port and firewall notices** — directly under the band, drawn only
  when something needs doing or explaining, one notice row each (icon ·
  title + one line · vertical hairline · action): a listener that could
  not bind (who holds the port, or that Windows reserves it; **Use port N**
  with "PCs already paired must be invited again"), or the firewall check's
  verdict with its one fitting action (**Allow through firewall**, whose
  line says which prompt Windows will show; **Open network settings** for a
  Public network, which opens the Wi-Fi or Ethernet page of that network's
  adapter when the check knows its kind (Network status otherwise), where
  its profile is switched; **Open Windows Firewall** for a Block rule; **Copy
  details** for a Domain (work) network, policy, block-all, another
  firewall product or a refused program; **Check firewall** when the check
  could not be read). After a declined prompt the Allow row keeps **Allow
  through firewall** and adds **Copy details** beside it, the one row with
  two actions: the next step may be someone else's. While an action runs
  its button reads "Working…" and keeps focus; when its row is replaced,
  focus moves to the row or line that replaced it. Every click ends in a
  line: declined, failed (with the step that failed), another change still
  running, or the check after it failing (then the could-not-read row with
  Check firewall). On Windows, a listener offered on both a Private and a
  Public network gets its own row for the Public one ("Works over
  Tailscale; not over Wi-Fi (Public)." with "If you trust Wi-Fi, set it to
  Private in Windows Settings.") and **Open network settings**, on every
  surface, the Remote page included. An earlier
  Windows prompt that opened wmux to public networks gets its own row with
  **Open Windows Firewall** (after a Fix it adds that this port is now
  blocked on public networks). Tone: warning — the caution yellow on the
  glyph and the notice hairline only; no wash, never the needs-you orange,
  no rail badge, not counted in Needs you. The steady "allowed" state lives
  in Details; under the band a muted "Allowed … Now press Connect again on
  the other PC" shows only right after a Fix, with "Another PC reached this
  one at 14:02" once one has. The copy never says "fixed". The check runs a
  PowerShell process, so it runs when the page opens, on Check firewall,
  after a Fix, when the listener starts or moves to another port, and once
  when wmux comes back to the front after **Open network settings** or
  **Open Windows Firewall**; never on the 10 s poll. The area under the band
  is one polite live region, so a row that replaces another is announced.
  The same rows appear in Connect a PC's invite tab (a
  bind failure; after copying, a muted "If the other PC can't connect, come
  back here and check the firewall." with a ghost Check firewall), Settings
  › LAN (A2A and LanLink) and Phone access settings (a failed start with
  Use port N in the stopped body; the firewall row while exposed to the
  network);
  there their actions are always secondary.
- **Tailscale** — inside the same band, under a `--stroke` hairline: four
  checks from one read-only `tailscale status --json`, run when the page
  opens and on **Check again** (never on the 10 s poll): Tailscale
  installed · Running and signed in · This PC on the tailnet · Your other PC or phone
  visible. All passing, the four sit on one line with a green tick each and
  a muted "Ready · N other devices online". Otherwise each gets its own row;
  the first failure says why (Tailscale is off, signed out, waiting for
  approval, no other device online) and carries the ONE button that fixes
  it, and the checks after it are muted "not checked yet". Buttons only
  open: **Download Tailscale** (the official page), **Open Tailscale**
  (brings the app forward; to sign in, with a muted line on what to do
  there), or **How to add it** (unfolds how to sign the other device in to
  the same account). Nothing ever runs `tailscale up` or installs anything.
  The failed mark is the caution yellow warning glyph; the rows stay
  neutral and no orange is spent.
  The same button follows a Tailscale failure elsewhere: Phone access
  settings' notice and the Pair a phone dialog's readiness line, and every
  place a connection to another PC starts (Connect a PC, the attach and
  Pair again dialog), which check Tailscale
  before connecting to a piece whose every address is in the tailnet range.
  An address that is surely Tailscale's (a `*.ts.net` name, or one its
  status lists as a peer) is not tried when the check fails, which is said
  at once. Any other 100.64/10 address (other overlays share the range) is
  tried, and, when Tailscale is installed here, the reason is added only if
  the other PC is not reached. An
  unreadable status, or this PC offline from Tailscale's control server
  (known peers still carry), never holds a connection back.
- **Needs you** — drawn only while something waits, inside an
  `aria-live="polite"` region: ONE block with a 1px `--attention-hairline`
  border over `--selection-subtle` (no wash), rows split by `--stroke`
  hairlines. Rows: a link request (one sentence naming both ends — "DESK
  wants to link its Web/claude with this PC's api / build. Once accepted they
  send each other work and read the results." — its age, that the pane names
  are the other PC's report, the other PC's security code prefix when known,
  same repo or the repo-mismatch warning, the direction; Decline, Accept);
  held remote work (the quoted task, why it is held; Send back, Deliver to
  the pane now — never re-routed on its own; a hold for the Coordinator clears by itself,
  so it is a quiet muted line under the block, not a row and not counted);
  a PC whose security code changed
  (how many links removing it ends; Remove asking twice, Pair again…, which
  opens Connect a PC on Paste when this PC joined that one and on Invite when
  it joined this one). There is no pane picker on a request: the request
  already names this PC's pane. A **pane another PC shared** is its own row
  (2026-10-21): one sentence naming that PC's pane as its report, its age,
  the other PC's security code prefix, its agent and repo, the directions it
  offers and how long it stays open (an hour); Decline, **Accept…**. The row
  has no pane picker either: Accept… opens the link dialog with that PC and
  its pane fixed, this PC's pane picked there (the focused pane first), and
  the directions starting as offered, only narrowable. It counts in the
  Needs you number like a request; its toast offers Review only.
- **One list** (one hairline container, 36px rows on shared columns: icon ·
  13px/500 name · 12px muted meta · status · actions), in groups with a muted
  heading and count:
  - **Other PCs** — every A2A-paired PC (either role), one row per A2A
    hostId and never merged with another transport's record (an A2A PC and
    a LAN peer with the same name are two rows): its address, link
    counts and "Messages to send N", then what this PC allows that PC, one
    slot per permission ("Can see 2 panes here" for a PC that joined this
    one, from its exposure; empty for a PC this PC joined), with one more
    slot kept empty for starting new agents so it lands without reshaping
    the row; the status, and a ⋯ menu named after it
    (Link panes…, Link Moa…, What this PC can see…, Remove; portalled so the
    list's clip never cuts it, Escape on its button closes it first). Removing
    a PC drops both pairings this PC holds for it (the one it joined and the
    one that joined it); there is no one-sided removal. It says when the
    other PC was not told, and which side is left after a partial failure.
    Right under the row sits its remote approvals row (nested, an elbow):
    "Agents on <PC> can allow or deny permission prompts in tasks they sent
    here" with Off / Tool only / Command as a segmented control. Raising it
    asks in the row (Cancel, then Confirm as a neutral secondary) with one
    line under it saying what it allows; lowering it applies at once. A
    damaged settings file reads Off with one line saying so. No colour.
    Its live links
    sit nested under it (an elbow, `mine ↔ PC/theirs · direction`, or
    "waiting for PC to accept" with Check; Unlink asks twice). A pane this
    PC shared with it and not yet accepted sits there too (2026-10-21):
    `mine → PC · shared, waiting for PC to accept` with Withdraw, neutral
    (it waits on the other PC, so no hairline and no count). Then the
    workspace shares (remote hosts): Open unfolds that host's workspaces in
    place, each with its own Open; Pair again when its credential was
    refused. No path chip: Tailscale is the default, and the address that
    connected is not known to the renderer, so LAN is never guessed.
  - **Phones** — paired web devices: what each is viewing ("Viewing api /
    build", from the daemon's live streams, named here), whether it may
    type, and a direct Revoke asking twice (no ⋯ menu). Before Revoke, a
    ghost that changes the typing grant in place, with no re-pairing: Make
    view-only applies at once; Allow typing asks once in the row (Cancel,
    then Allow typing as a neutral secondary, never the red), with one line
    under the row saying what it allows: approving requests and typing into
    panes on this computer. In the last 14 days before a device ends for
    lack of use, the line under its row says how long it was not used and
    until when opening wmux on it keeps its access. A device that ended that
    way keeps a row for 30 days after the live ones: "Access ended: not used
    for 90 days" in its meta, Disconnected, and **Pair again** (secondary),
    which opens the phone pairing, or for a computer Connect a PC on Invite
    with sharing workspaces ticked.
    A computer's row says that access to shared screens ended and, while any
    A2A PC is paired, a line that a pairing under Other PCs still works. Ended
    rows are neutral, count neither in the group's number nor in the summary,
    and are not in Needs you: the remedy is on the device.
  - **Message links** — LanLink peers, messages only (a revoked one says
    Revoked in its meta). Paired from Connect a PC's LAN tab.
  - Status words are three: Connected, Disconnected (with "Disconnected 3h
    ago" when known), Waiting. A PC known only because it joined this one,
    with no stream since wmux started, is Disconnected with its last-seen
    time, never a standing Waiting. The live dot is neutral, filled only while a
    connection is held. With nothing anywhere, the list gives way to one line
    of explanation and Connect a PC… as the primary.
- **Recent activity:** its own short list (paired, revoked, host added,
  connects seen while the page is open).
- **Connect a PC dialog:** four tabs, and neither opening it nor showing a
  tab has a side effect: both only read state (the A2A status and the local,
  read-only Tailscale check; nothing goes over the network until Find PCs or
  Make this PC discoverable is pressed). It opens on **Tailscale**, its first
  tab, when that check (waited for at most 1.5 s) finds this PC on the
  tailnet; otherwise Tailscale is the last tab and the dialog opens on
  **Invite this PC** only while the A2A listener is already up, else on
  **Paste an invite**. The tab order is fixed once the dialog paints, so a
  check that lands late never moves a tab. Focus starts on the tab's first
  field or primary (Find PCs, the paste field, or Create invite), never on
  the close ×. Invite shows **Create
  invite** as the primary; with the listener off it reads **Turn on and
  create invite**, with one muted line above it naming what it turns on and
  the port it listens on, and pressing it is what turns the listener on (a
  muted line says so after, and the page's line follows at once). Create
  invite opens an invite and copies it (Copy reads "Copied" for
  1.5 s, is the primary and stays for re-copying), shows the 8-character
  code grouped as ABCD-EFGH under it for reading out (display only: the
  whole invite is what is copied and pasted), lists the addresses the
  other PC tries in order with "Tailscale" beside the tailnet ones, and
  counts down to expiry with Discard code. When a PC redeems the invite, the
  dialog turns into "<PC> joined. Choose what it can see" with the exposure
  checklist, nothing ticked. Paste reads the clipboard only on its Paste
  button and shows it masked; it routes by shape: `wmux-a2a://` joins over
  A2A (then offers Link a pane now), and every remote-host shape — a pairing
  link, a `wmux web` URL with its token, an address and a code — pairs a
  workspace share. Nothing connects before Connect, which is secondary
  while there is nothing to connect or a connect is in flight.
  Under Paste, one ghost link, "No invite? Add a PC over SSH…", opens the
  Add PC over SSH dialog for a computer that cannot send an invite.
  **LAN** pairs a message link with a PC on this network by a 6-digit PIN:
  Generate PIN (never on open) shows the PIN in two groups of three, its
  2-minute countdown and this PC's address, and Join takes the other PC's
  address, port and PIN. While LAN messages are off or no network interface
  is picked it says so and opens Settings › LAN. A PIN window the tab opened
  survives switching tabs and is closed when the dialog closes.
  **Tailscale** finds this user's wmux PCs on the tailnet and pairs by
  matching codes. "PCs found on your tailnet" starts with **Find PCs**
  (primary); the list (one hairline container: device as Tailscale names
  it, then OS, wmux version and login) re-scans every 5 s for 2 minutes,
  then offers Search again. The first connectable row's **Connect** is the
  primary; a PC already joined reads "Connected", and one on another
  protocol or no longer discoverable is greyed with why. Under a hairline,
  "This PC" offers **Make this PC discoverable** (secondary; **Turn on and
  make discoverable** with a muted line when A2A is off). While discoverable
  the tab shows only a hairline band (neutral live dot, "This PC can be
  found · m:ss left", the name tailnet devices see, Stop) and, when a
  device asks, ONE card: a 1px `--attention-hairline` over
  `--selection-subtle`, no wash, with the device as Tailscale identifies it
  (name, account, OS, tailnet address), "Is it the same code as on the
  requesting PC?" with the 6-digit code in two groups, and Deny, **Allow**
  (the one primary). While another tab shows, a waiting card marks the
  Tailscale tab with the attention dot; the dialog never switches tabs by
  itself. After Allow, once the other PC confirms and pairing finishes, the
  dialog turns into the exposure checklist, nothing ticked. While this PC's
  own request is out, the dialog is retitled "Connect to <PC>", hides its
  tabs and footer, and shows only the code, its countdown and Cancel; once
  the other PC allows, the requester confirms the code too: the line says
  so and **Codes match · Connect** joins Cancel as the one primary (Cancel
  is off once the join starts). Joined, it offers Link a pane now.
  Closing the dialog closes a window the tab opened and withdraws a
  request it sent.
- **Link dialog from this page:** picks the PC when there is one, picks the
  other PC's pane when there is one choice or one on the same repo, and
  offers this PC's pane with the focused one preselected.
- **Orange budget:** one event, two marks at most — the Needs you block's
  hairline and the Remote rail item's number badge (link requests + held
  work + PCs whose security code changed, the same count from one store
  slice, cleared while the daemon is away). Link request toasts offer Review
  only: the repo a request names is the other PC's claim. The summary line, headings and activity stay neutral. The page's
  one primary is the first Accept, else (empty page) Connect a PC…, else
  the port or firewall notice's action (Use port N, or Allow through
  firewall). The firewall and port notices spend no orange.
- Ids show only as needed and never in full; tokens and invite codes render
  only inside the dialog that made them.

### Git

Opened from the rail (the branch icon under Remote) or by clicking the
branch text in the titlebar. It is about the **repo**, not its branches:
the whole sheet (see Rail and pages) with 28px sides; the header
is the repo as `owner/repo` at the title size (the folder name without a
GitHub remote), a small GitHub link icon beside it, a muted line with the
open counts ("12 issues · 4 pull requests", "100+" at the read cap), and a
refresh button. Nothing about branches or worktrees sits above the lists.

- **Repo switcher:** the repo name is the switcher, a "Current repository"
  listbox: a filter field, **All repos** on top, every repo of the open
  workspaces grouped by remote (a checkout label when one remote has 2+
  clones; the open counts only when already read), and **Follow active
  workspace** at the bottom. Type to filter, arrows, Enter, Esc; focus
  returns to the name. The default follows the active workspace; a picked
  repo stays, across restarts too, until another is picked or Follow is
  chosen, so switching workspaces never moves the page. A pick whose repo
  has no open workspace left follows the active one with a muted line, and
  comes back when a workspace reopens there. The picked repo's lists,
  worktrees and hand-off owner come from its group.

- **Branch bar:** at the top of the **Worktrees** tab, one line: the active
  workspace's branch in mono, ahead/behind, uncommitted files `+N −M`, the
  PR badge with its CI state, then Diff, Go to terminal and the **ship
  button**. A `--selection-subtle` fill, no border. It trusts the pushed git
  status only when that status is about this very worktree.
- **Ship button:** the one primary on the page. Its label is the branch's
  next step: Commit (a message box; commits every change, new files
  included), Push, Create PR (`gh pr create --fill` with an editable title)
  or Open PR. A caret opens a menu with the other steps that can run now;
  Open PR stays beside it while the next step is something else. A step that
  cannot run is disabled with its reason in a muted line (a merge session,
  a detached HEAD, no upstream, behind the upstream, the default branch).
  Commit needs no upstream; Push and Create PR do. main re-checks each step.
  Where the repository does not know its remote's default branch, a press of
  Create PR asks the remote first (the button reads Loading…); on the default
  branch the button then says so and is disabled, and a press from the menu
  gets its reason in the same muted line.
- **Tabs:** text tabs **Issues · Pull requests**, then **Worktrees** as a
  quieter, secondary tab at the end, set apart by a gap with no rule (the
  active one carries the 2px accent bar; a first visit opens on Issues,
  then the last tab is kept; a repo with no origin remote opens on
  Worktrees, shown but not saved, until a tab is picked while it is shown)
  over a hairline. All repos (from the switcher) shows Issues and Pull requests
  as **one flat list** across repos, newest update first, each row ending
  in a small neutral **repo tag** (`--selection`, `--chip-radius`, 11px;
  the full owner/repo in its tooltip). Over it, a row of **repo chips**,
  one per repo with its open count: multi-select, none on means every
  repo, on is `--selection` and off a `--line` hairline. A repo with
  nothing open keeps a dimmed chip without a digit; a repo still reading
  shows a small spinner, a first read held by GitHub's rate limit a
  muted clock, a failed read a red ✕ with the reason in the tooltip.
  A row's tag toggles its repo's chip; a selection in a repo the chips
  leave out is cleared. The flat list is split into **who-acts-next
  sections**, in order **Needs you · Ready to merge · Agents on it ·
  Waiting on others**, newest update first within each. A section header
  is a fold toggle with its name and count; Needs you and Ready to merge
  start open, the other two folded (the fold is kept in the UI store), and
  an empty section is not drawn. Needs you's dot and count are the
  attention orange, the page's one accent; Ready to merge's check is the
  success green as an icon only; everything else is neutral. The turn is
  judged from wmux's own signals: the PR's state (checks, mergeable,
  review, draft), its work link to a pane and that pane's live agent
  status, the signed-in login and the viewer's role on the repo (read
  when the page shows and again on its refresh, never polled; a row takes
  its own host's login and the role of the repo it was read from, the role
  kept per signed-in login). Another author's PR counts as Needs you only
  where the viewer can write; elsewhere it waits on others, and so does an
  unrouted issue not assigned to the owner on a repo known to be
  read-only. With the login unknown, any PR on a repo known to be
  read-only waits too. A host wmux reads no identity on (anything but
  GitHub) has neither, so its items count as the owner's. A PR
  with no CI that is mergeable and needs no review is Ready to merge.
  Under the page title, a muted **summary line** names each non-empty
  section with its count (`Needs you 3 · Ready to merge 2 · Agents on it
  5`); a name opens its section and scrolls to it. The chips filter
  first, so the counts and the summary follow them. A **Flat | By repo**
  segmented control at the toolbar's right brings back the grouped view:
  every open workspace grouped by repo (the active repo first; clones of
  one remote are one group), another repo's group opening on demand and
  reading once. The flat list reads every repo once up front; in both,
  only the active repo's list polls. Worktrees stays grouped by repo, with
  the sections inside each checkout. The branch
  bar shows on Worktrees only when the active workspace is in the shown
  repo.
- **List / detail:** Pull requests and Issues are a split, the list ~30%
  and the detail the rest, each scrolling on its own (the page itself does
  not scroll); stacked on a narrow sheet. A list row is two lines: mono
  `#N` and the title, then a meta line. A PR's meta says **what it needs
  next in words** (CI failing, Conflicts with base, Changes requested, CI
  running, Review requested, Approved, mergeable, Draft …), red only for a
  failing check or a conflict, beside the checks dot, the author and the age.
  An issue's meta has up to three **neutral label chips** (`--selection`,
  11px; GitHub's label colours are not drawn), a comment count and the age.
  The selected row wears `--selection`. Over each list, "Updated Xm ago";
  when a read fails the last list stays under "Could not refresh … Retry";
  on GitHub's rate limit, "GitHub rate limit, retrying at HH:MM". Issues add
  a filter select (All open, Assigned to me, Created by me, With label).
  Issue and PR rows drag as refs (`application/x-wmux-issue` /
  `application/x-wmux-pr`) — see Hand-off below.
- **Detail:** a sticky header (the title at 16px, then `#N`, the repo, the
  state in words and the author; Open on GitHub on the right, with an empty
  slot kept for who acts next) over the body: for a PR its branch, review
  and checks, then the comments; for an issue its labels, assignees, body,
  comments in order and a closed line. The header also carries **Send to
  agent…** (a picker over the live agent panes: the keyboard way to hand
  off) and, for an issue, **Start in a new worktree**. Bodies go through the app's
  text-only markdown: real http(s) links (opened in the browser), read-only
  task boxes, blockquotes and tables. GitHub's HTML is never rendered as
  HTML: comments and scripts vanish, `<details>` becomes a collapsed
  disclosure labelled by its summary, other tags reduce to their text.
  Nothing selected is one quiet line, drawn only while the list has a row
  to select; otherwise the pane stays empty.
- **Worktrees tab:** the new-worktree line and, while one runs, the merge
  session on top (one found on the disk after a restart waits as Ready with
  Run checks: opening the page starts nothing), then the worktrees in the
  flat list's who-acts-next
  grammar, as fold sections in order: **In use** (a workspace on it),
  **Uncommitted changes** (no workspace, changes on disk: work nobody is
  on), **No open PR** (no workspace, a tree known to be clean, a branch,
  and the repo's open PR list the page already holds is complete and has
  none from it; with no list held, or one that may be cut off at its read
  cap, the row stays in No workspace), **Cleanup candidates** (a workspace
  whose PR is merged, with a clean tree and no agent working or asking
  there; or no workspace and prunable; or no workspace, a tree known to be
  clean, and detached, or no commits in 14 days with a held, complete
  open PR list that has none from it),
  captioned as something to check before removing, never as safe to
  delete, and **No workspace** (the rest). The main worktree, a locked one,
  a merge session's and one with submodules checked out (changes inside them
  are not counted) are never candidates. The sections are judged from
  what wmux already reads: the worktree list, every worktree's uncommitted
  state (the diff counts where a workspace sits, a status-only count
  elsewhere: local git, once per load, a few reads at a time; a failed
  read is unknown, never clean), the workspaces on each worktree
  with their pushed PR status and live agent status, and the open PR list
  of the header's read or a Pull requests list; the tab reads no PR list
  of its own. All headers stay neutral (no orange: none of these is a
  question waiting on the owner), every section starts open, and while two
  or more sections are non-empty a summary line under the page title names
  each with its count and jumps to it (one section is its own header). A row in Uncommitted changes, No open PR or Cleanup
  candidates can be **snoozed** (1 hour, 1 day, 1 week, or until it
  changes): it moves to a folded **Snoozed** group at the end, with
  Unsnooze, until its time passes or its state changes (another section,
  a new commit, a different count of changed files), whichever comes
  first. One row per
  worktree: the branch in mono over the workspaces on it (each a link that
  switches to it) or its folder, the PR, the diff stat (green/red), the
  accent dot only on the active pane's worktree, and Diff / Open / Merge /
  Remove floating over the faded right edge on hover.
- **Remembered:** the picked repo, tab, issue filter, selected item, list
  scroll, the All repos layout, its repo chips and its folded sections (the
  Worktrees tab's too) live in the UI store and
  survive leaving the page; the picked repo, the tab, the layout, the
  chips and the Worktrees snoozes are also kept per viewer across restarts. Anything that lands on a pane (Diff, Open, Go
  to terminal, a workspace link) returns to Workspaces.
- **PR review (detail pane):** under the facts row, in order:
  - **Checks:** a row per check (a green tick for pass, a red mark for fail, a
    muted mark otherwise) with Open on GitHub. A failed GitHub Actions run gets
    Show log, which shows the failed jobs' last 200 lines as plain text in a
    mono block (ANSI stripped, never markup), and Rerun failed jobs, which only
    ever runs on a click. Polled every 30 s only while the page and window
    are shown and the PR is open.
  - **Review:** "Applies to commit abc1234", one text box, and Approve /
    Request changes / Comment as quiet buttons.
  - **Squash and merge:** the one primary. It opens an inline editor with the
    subject "<title> (#n)" and an empty body. While the PR cannot merge, it is
    disabled with the reason in a muted line (checks failing or running,
    conflicts, draft, behind, blocked, not open).
  - **Files:** one row per changed file with its counts; open, it draws the
    hunks with an old/new line gutter. A gutter click opens a line comment
    composer. Review threads sit under their line with a reply box; outdated
    ones are listed under the file.

  The pane pins the head it first showed. When new commits land, a muted
  line "New commits were pushed since you loaded this PR" with [Reload]
  holds every write until Reload pins the new head and reads files, threads
  and checks again. Every write names the pinned head, and main refuses if
  the PR moved ("The PR changed since you loaded it"; drafts are kept).
  Drafts remember their head per field; a line comment written on an older
  head offers Discard or Re-anchor. A closed or merged PR turns the writes
  off with the reason. File-level comments sit at the top of their file. The header slot shows who acts next when a
  work link names the PR: "Next: you · review" or "Next: <agent> · working".
- **Hand-off:** an issue or PR dropped on an agent pane or a sidebar
  workspace row (holding the drag over the rail's Workspaces button for
  half a second opens that page; a held row gets a dashed accent outline)
  opens a small popover at the drop point: "Send issue owner/repo#N to
  <agent> in <workspace>?" (a workspace row asks which of its agents), the sanitized
  title, an optional note, then Start in a new worktree (issues only),
  Cancel and the one primary, Send. Esc or a press outside cancels. Work
  already linked to the item shows "Already in progress in <workspace>"
  with Send anyway. The agent receives a fixed two-line reference (the
  item, its URL, the `gh` command to read it) and the note, never the
  item's own text, through the gated A2A delivery that waits for nobody to
  be typing in the pane and only into a live agent. A send that did not
  land says "Did not send …" with the reason in a few words (someone
  typing, the agent left, no live agent). Only a drag that began on a Git
  page row of the same repo is accepted.
- **Not connected:** signed out for a GitHub remote, the whole page below
  the title is a centred **connect card**: one primary, Connect GitHub, and
  Check again. Connect runs gh's device sign-in in the background and shows
  its one-time code large in a dialog with Copy code & open GitHub; the page
  refreshes itself when gh reports the sign-in (it gives up after 10
  minutes). If gh gives no code, the dialog offers the terminal-tab sign-in
  (`gh auth login --web`, or the command to copy when no tab can show it).
  gh not installed shows the install command for the OS and Check again.
  gh keeps the credential; wmux stores no token.
- **No remote:** a repo with no origin remote shows, on Issues and Pull
  requests, one card in the list's place: "This repository has no origin
  remote.", one line saying the lists are read from origin on GitHub or
  GitLab, the command in mono with Copy (`git remote add origin <address>`,
  or `git remote set-url origin <address>` when origin is set but names no
  host), and Check again, which refreshes the whole page (the repo's name
  and link too). Copy says Copied only once the clipboard took it. No
  primary: nothing on the card does the fix itself.
- **Cost:** pull-only and only while the page is shown. The shown PR or
  issue list polls every 30s while the window is visible.
- **Rail dot:** a red dot on the Git icon while an open workspace's open or
  draft PR fails its checks or conflicts with its base (pushed PR status
  only, never a saved one); the button's name says why. Nothing at zero.

### Plugins

Owner-approved 2026-10-21. A catalog page in the sidebar's shape: a 300px
`--bg-mantle` list column beside one detail, told apart by tone alone.
Opened from the rail's puzzle-piece item, the command palette (Open Plugins,
a rebindable shortcut with no default key) or the `connectors` route.

- **List column:** the 16px title "Plugins", a search field (filters every
  section by name and tagline; Escape clears it), then sections under 11px
  muted headings, in order: **Signature** (catalog entries whose data flag
  `signature` is set — today Office), **Catalog** (the other catalog
  entries — today Agent status), **Installed** (every installed bundle that
  is not in the catalog; drawn only when there is one), **Skills** (one row,
  only while the bots are on) and **Connectors**
  (one row, "MCP connectors", that shows the existing Connectors content in
  the detail). A section with nothing in it is not drawn. A row is a 32px
  tile with the entry's glyph (`--selection` fill; a Signature entry's tile
  is the text colour inverted, still neutral), the name at 13px/500 over a
  one-line 12px tagline, and a right-aligned 11px muted state: Not approved,
  On, Off, or nothing while it is only available. The selected row is the
  10px `--selection` pill (plus the look's `--select-ring`); the arrow keys,
  Home and End walk the rows and select as they go. The selection is kept
  while the page is away.
- **Detail:** the name at 16px/500 with a
  neutral Signature badge for a signature entry, a 12px credit line
  (publisher · licence · version; name · version for a bundle installed by
  hand), then the **preview** (owner-approved 2026-10-22): each catalog
  entry ships one real capture of its own rail page in the light theme
  (taken on an isolated instance with fake agents; never a mock-up), a
  webp renderer asset. It sits on the detail background in a reserved
  16:10 box up to 620px wide, with one `--line` hairline and the 10px card
  radius — no fill, shadow or glass — decodes lazily, and its alt text
  names the plugin ("Office plugin preview"). A bundle installed by hand
  has no preview. Then the description, then **What it can do**: one line per declared
  capability with a muted check, its plain-language label and the
  capability in mono, and — when it declares nothing that reaches terminal
  text (`terminal.read`, `pane.search`, `notifications.read`,
  `computer.observe`) — a muted no-entry mark and "No access to terminal
  content".
- **Skills detail:** the name, one line on what a skill is and is not, then
  three sections under 12px headings: **Comes with wmux** (title, one line, a
  small neutral Give to bots), **Mine** (the My skills list, with Add a folder
  and Add a file under it) and **Your bots'** (each bot's name, which opens its
  settings, over its skills and versions, a ready-made one by its title; over 15, one muted line advises
  fewer). A muted line under a skill names the bots that have one of that name
  and which version. Give to bots opens the skill window of Bots.
- **Actions, one primary per state:** available → **Install** + README
  (opens the bundle's README on GitHub); installed but not approved →
  **Review permissions to open** + Uninstall; approved → **Open** + Disable
  + Uninstall; disabled → **Enable** + Uninstall. Installing grants nothing:
  only Review permissions asks main to show the approval dialog. Uninstall
  asks in place (the hint, Cancel focused, then a red Uninstall), and is
  offered only for a bundle the catalog installed; a bundle installed by
  hand offers Disable instead and says its folder is removed by hand. Under
  the actions, one muted note for the state ("Installing grants nothing. It
  stays closed until you review its permissions." and so on). A bundle that
  failed to load is listed as a muted line under the list.
- **Files (commander) layout buttons** (owner-approved 2026-11-30). The
  one, two and three panel buttons at the foot of its toolbar each draw one
  small window frame in the text colour (20 × 14px, 1.5px stroke, 3px
  radius) split by vertical lines into that many panels. Never separate
  boxes: a lone tall box reads as a missing-glyph box (▯). The pressed
  layout is the `--selection` fill, never colour.
- **Settings has no Plugins tab** (2026-10-28): the rail item is the way in.
- **Narrow sheet** (under 640px): the list stacks over the detail.

### Settings

A page with the same tabs and rows as before (see "Settings" under
Component rules). Escape closes a dialog opened from Settings before it
leaves the page.

## Sidebar (Workspaces page)

- Opens on a plain **"Workspaces"** title with a muted count and icon
  buttons (new workspace, filter). 264px by default, resizable 220–400px from
  the inner edge.
- **`+` menu, Browse WSL folder… (proposed):** a plain label + description row under Browse Folder, shown only on Windows with at least one WSL distro; one distro opens the folder dialog on its share; several give the row a trailing `›` and open a flyout submenu of the distros as plain rows (the sidebar's "Open with" submenu pattern: hover, click or ArrowRight/Enter opens it, Escape folds it before the menu). No new colour.
- **Workspace filter:** the filter button (or Ctrl/Cmd+F) opens a popover —
  the text search on top, then checks for **bookmarks** (Bookmarked only),
  **status** (Needs you, Running,
  Waiting (usage limit), Waiting (provider), Idle — the sidebar's own
  classification; Waiting applies where the row would otherwise be idle, like
  its clock mark, and a usage limit wins over a provider wait),
  **kind** (has an agent, terminal only), **agent** (Claude Code, Codex,
  other) and **other** (has a PR, has changes, fan-out tasks only, or hide
  fan-out tasks). Checks in one group widen; groups narrow each other. While
  anything narrows the list the button carries a dot, the header reads
  `4 of 9`, and a row of chips under it removes one check at a time or clears
  them all. Nothing left says "No workspaces match" with Clear filters; a
  selected workspace the filter hides is called out above the list and stays
  selected. Arrow keys move through the popover, Space or Enter toggles,
  Escape closes it. The checks last for the session.
- **Groups (owner decision 2026-11-29, #3273):** a named group's header is
  the settled-group header; its open rows sit one step in, on a
  `--border-soft` guide 9px from the list edge with the rows 4px past it, the
  same guide the nested fan-out tasks hang on, so a nested task inside a group
  reads as a second step. Ungrouped rows keep the list's depth, so the last
  grouped row and the first ungrouped one below never look alike. Bots-page
  folders use the same recipe (Bots › Folders).
  **Drag to file (#3273):** in Manual order a row dropped on a
  group's header (which takes `--hover-fill` as the drop mark; a folded group
  stays folded) or at the line between its rows is filed there, and a grouped
  row dropped on the ungrouped rows below the groups (that area tinted
  `--hover-fill`, a row high while empty and a row is dragged) leaves its group; a drop that
  would change nothing is not offered.
- **Rows:** a 500-weight title over a 13px meta line. The selected workspace
  is one 10px-radius `--selection` pill inset 8px from the edges; its agent
  rows are indented text with no inner box or guide line. Hover is
  `--hover-fill`, and the row actions sit in the row's flow: at the end of the
  git line, where they take the place of the diff counts and the PR badge, at
  the end of the name line on a top-level row with no branch, or on a line of
  their own on a nested task row with no branch. The name never gives up more
  than the actions' width, the roster chip stays, and nothing is faded. The
  actions reveal wherever the card shows its hover fill, and keyboard focus on
  the row reveals the same layout. Hovering a nested task row reveals only
  that row's actions, never its owner's. The list never scrolls sideways.
- **Company row** (owner-approved 2026-10-30): the row menu's **Make
  company…** opens a dialog (Mission; CEO, a radio list of the workspace's
  panes in one grouped container, a pane with no agent listed but disabled;
  optional Standing orders; **Make company** the one primary). A company's
  menu offers **Open board** (the board tab, see "Pane: terminals and work
  area"), **Company settings…** (the same dialog, filled in), **Add a seat
  on this PC…** and **Add a seat on another PC…** (both below) and
  **Dissolve company**. Line 2 is the mission
  after a small muted org-chart glyph where the branch icon sits, never the
  git line: the row has no branch, PR badge or sync badge, since with panes
  in different worktrees they are
  whichever pane reported last. No mission leaves line 2 empty; a needs-you
  question still takes it. In the roster the coordinator's row comes first
  with a muted `CEO` after its title, in the agent-kind slot and style; a
  row's title is its pane label (Rename pane) when it has one, and the trailer
  keeps live activity, else the coordinate. The company adds no colour.
  **Add a seat on another PC…** (owner-approved 2026-11-01, mockup round for
  other-PC seats), also the link that ends the board's Seats, is the Remote
  page's Start an agent… for the company, with the replies going to the CEO
  pane. One dialog: the title, then `Asks that PC to start an agent for
  <company>. Its replies come to <CEO>, the CEO.` Fields two to a row: PC
  (the paired PCs this one may ask, each marked online or offline) and Agent;
  Folder (one that PC lists) and Subfolder (optional); Name (the pane-label
  rules, a free `<pc>-dev` by default; it names that agent here) and Wait for
  that PC; then Owns (optional) and the First message, read-only and sent
  exactly as shown: who the seat is, for which company and on which PC, what
  it owns, who its CEO is, that briefs come as tasks with Goal, Scope,
  Acceptance, Verify and Report, how it finishes one, and the standing
  orders. The Remote page's rules hold: an offline PC gets the note on how
  long the ask waits, a message the final pass would change is shown changed
  and goes on the next Send, a refusal keeps the form and says why. The
  footer's muted hint says that PC asks its owner first unless it always
  allows this one, and the agent works in its own worktree there; Cancel and
  `Ask <PC>`, the one primary. With no PC to ask, each paired PC's reason
  shows, with Open Remote page (secondary) and no primary. While the CEO seat is
  vacant the menu item is disabled and says why, and the board has no link.
  **Add a seat on this PC…** (owner-approved 2026-11-01, PR 5 plan), right
  before the other-PC item and also a link at the end of the board's Seats,
  adds a staff seat here the way a preset makes one. One dialog: the title,
  then `Starts an agent for <company> on this PC. It takes briefs from <CEO>,
  the CEO.` Name (the pane-label rules, the first free `dev`, `dev-2`… by
  default; a name another pane carries is refused, never suffixed) and Agent
  (the installed agents a preset offers, Claude Code by default) side by
  side; Owns (optional); then a read-only **Works in** line, a muted label
  over `--text-sub`: the seat's own worktree of the company folder on a new
  branch when that folder is a git repository, else the company folder. A
  repository that can't have a seat worktree (a bare one, one with
  submodules, or one that uses Git LFS) names the folder itself, with the
  reason (`…/repo itself: a bare repository can't have a seat worktree`). A
  seat that would share a folder that is not a repository with another
  staff agent gets a note saying so and cannot be added. A refusal keeps the
  form and says why, as the other-PC dialog does; at the pane cap the
  split's own message shows. Cancel and **Add seat**, the one primary. The
  company comes forward and the seat opens as a new pane below its last
  staff pane (right of the CEO when it has none), named and started like a
  preset seat with its brief as the agent's first prompt. Once that agent
  is up, the CEO pane gets one line through the gated delivery, never
  before: `wmux: #<name> joined the company (owns <what>; branch <branch>).
  Brief it like your other seats.` While the CEO seat is vacant the menu
  item is disabled and says why, and the board has no link.
- **Company presets** (owner-approved 2026-10-31, mockup round 6): the
  titlebar + menu lists them under a muted **Company** heading, below the
  layout presets, as label + description rows like theirs
  (CEO + researcher + 3 devs, Lead + reviewer). A pick swaps the menu for a
  dialog: Name and Folder side by side, Mission, Standing orders (filled
  from the preset), then the seats as a table (a CEO radio, Seat, Owns,
  Agent; an agent that is not installed is listed but disabled), a **Tell
  each agent its seat** checkbox, on by default, and **Make company** the
  one primary. A bad or repeated seat name, or two agent seats besides the
  CEO with no folder, says why under the table and disables the primary.
  A folder whose repository can't have seat worktrees (bare, with
  submodules, or using Git LFS) gets one muted note under Name and Folder,
  once an agent seat besides the CEO is there: the seats work in the folder
  itself, and why; with two such seats it adds that two agents can't share
  it and to choose another folder.
  Making it opens a new workspace with the CEO's pane on the left at half
  the width and the other seats stacked top to bottom on the right, each
  pane named after its seat (a name another pane answers to gets `-2`,
  `-3`…), carrying what it owns, started with its agent, and the CEO seated
  before any agent is up. Every seat but the CEO that starts an agent works
  in its own worktree of the folder's repository, on its own branch from
  origin's default branch; the CEO works in the folder. With the checkbox
  on, each agent's first message is its seat: its name, what it owns, the
  mission and standing orders, who it reports to, its worktree and branch,
  and for the CEO the other seats with their branches and the brief a task
  to them needs. The board is not opened for it; the row menu opens it.
  - **This folder's company** (owner decision 2026-11-02, insight 170):
    when the active workspace's folder keeps a company in its wmux.json, the
    + menu lists it first under Company, before the built-ins: its name, a
    muted `N seats` on the right, the muted line "This folder's company, from
    wmux.json in `…/a/b`" and, while it waits for a review on this PC,
    "Review it before it starts". Opening the menu reads the file again. A
    pick never makes the company: while it waits for a review it opens the
    review, else the New company dialog filled from the file (`New company:
    <name>`), whose Make company reads the file again and makes the company
    only while its company is still approved here. A company the file holds but cannot be read is a muted row
    that does nothing and says to fix it in wmux.json. The New company
    dialog's footer holds, on the left, the quiet underlined text button
    **Save as this folder's company** (never a second primary), enabled once
    a folder is chosen and the seats are valid. It reads the folder's
    wmux.json and confirms in the body, in a hairline box: where it saves,
    what the file holds (the name, mission, standing orders, the CEO, each
    seat with what it owns and its agent), what it never holds (launch
    flags, environment, tokens, folders, seats on other PCs), that a commit
    shares it and anyone who opens the folder reviews it before it starts,
    and which company it replaces; Cancel and Save, both secondary. A file
    in another folder, one holding settings not approved here, a folder
    outside a git repository or a file that cannot be read says why in
    place of Save. A save leaves the muted line "Saved to …/wmux.json." and
    the dialog open; Make company works as before. The review (Dialog
    anatomy) is titled `Review <name> before it starts` and names the file,
    then the warning notice (approving covers what is shown and the rest of
    the file, a changed file is asked about again, each agent reads the
    mission and standing orders as its first message; "You denied this file
    on this PC." or "This file changed since it was approved." when so), the
    seats as a table (Seat in bold with a muted CEO tag, Owns, Agent,
    Starts: the launch stem in mono or "plain shell", Works in: "this
    folder" or "own worktree"), the Mission and Standing orders verbatim
    under a `--line` left rule in `--text-sub`, and, while the file is not
    trusted or its setup command or copy list waits for a review, **Also in
    this file** ("approving trusts them too", and with a layout, that new
    workspaces in this folder can then open with it) with its commands,
    layout panes, setup command and copy list verbatim. Under them, always,
    the quiet underlined text button **Show the whole file** ("approving
    trusts all of it") reads the file again and shows it whole, for what the
    groups do not list (a key wmux does not know, an entry it dropped), in
    mono under a `--line` left rule, scrolling past 240px, drawn left to
    right in byte order. A CRLF line end shows as a line break. Every other
    character a reader would not see (controls, format characters such as
    the bidi marks, zero-width and other default-ignorable characters) is
    shown where it sits as its code point, such as a semibold `⟨U+202E⟩`;
    every run of bytes that is not UTF-8 shows as `⟨U+FFFD⟩`. Both are
    counted in a muted line above the text and never removed; past the
    first 2,000, the marks are plain text.
    The review shows the file as it was when it opened; when another read of
    the file differs (an edit, a save, the workspace moving to another
    folder, or the read for Show the whole file) it keeps that file on
    screen, says "This file changed while this was open." and keeps the
    primary off until it is opened again. Approving does not lay the
    file's layout over the workspace it was picked from, and a company's
    workspace never gets a layout laid over it on its own. An agent
    not installed here is named under the table and keeps the primary off.
    Footer: Deny on the left (not when already denied), Not now, and
    **Approve and make company**, the one primary: it approves the bytes
    shown with the company reviewed and makes the company in the file's
    folder only while the file still holds those bytes; otherwise the dialog
    shows the file as it is now with "wmux.json changed. Review it again."
    The wmux.json dialog lists the company in a Company group, with its seat
    count and "Approved to start from the + menu" or "Reviewed on its first
    start from the + menu"; its Trust does not approve the company, and
    neither does its re-approval of the setup and copy settings, since it
    does not show the company.
- **Keyboard:** the rows are a tree (`role="tree"`, each row's line a
  `treeitem`) with one Tab stop — the row the keyboard was last on, else the
  selected row, else the first. ↑ ↓ Home End move between rows in screen
  order (nested task and remote rows included), Enter or Space opens one
  (⌘/Ctrl adds it to the multiview), → opens its agents, ← folds them or
  steps out to the owner row, Shift+F10 opens the row menu. A row's own
  buttons join the Tab order only while the keyboard is on that row. When the
  stop's row leaves (closed, filtered, snoozed, folded away), the stop moves to
  the selected row, else the first visible one, so Tab always enters the list.
  Remote rows answer the same keys (Shift+F10 opens their menu). Focus is the
  app's ring: 2px `--accent`, inside the row, never the
  browser default.
- **Order control:** a sort button in the header, left of the filter, names
  the current order (`Order: Manual`) and opens a three-item menu —
  Attention, Manual, Recent activity — the same setting as Settings ›
  Appearance › Sidebar.
- **Agent not set up** (owner-approved 2026-10-21; shipped in #2535): while neither Claude
  Code nor Codex is ready (installed and signed in), one muted row at the
  sidebar's foot reads "Agent not set up · Set up" and reopens the setup
  wizard. Neutral text with no fill and no attention orange (nothing waits on
  an answer); the caution yellow is on its small glyph only. It is checked
  once after startup and whenever the wizard checks again, never on a timer.
- **Star on GitHub** (owner-approved 2026-10-21): the one place wmux asks for
  a star, in the same slot at the sidebar's foot (bottom left) and the same
  muted row: a small outline star in the text's tone, "Enjoying wmux?", a
  text button **Star on GitHub** and a trailing ghost × ("Not now"). Neutral
  text, no fill, no attention orange, no accent; only its two buttons take
  the hover fill and the focus ring. Below "Agent not set up" in priority:
  it waits until the agent check has run and found an agent ready, so the
  two never show together, and like that row it has no form in the
  collapsed rail. It shows only after real use, all of it local state (no
  telemetry): three days after wmux first ran it, and once 20 new agent
  sessions have started in panes since (counted from the agents' own
  session-start hook: a resume, a restored pane or a bot's worker does not
  count). × doubles the number, counts from zero again and keeps the row
  away for three days. Star uses the user's own signed-in gh (one PUT;
  then "Starred — thank you" for a moment and the row is gone for good);
  without gh, or if that fails, it opens the repository page and is gone
  for good too. Right before its first showing in an app session, a
  signed-in gh is asked once whether wmux is already starred; yes ends it
  unseen. **Settings › About › Links** keeps a permanent "Star wmux on
  GitHub" row with the same action.
- **Bot workers are not listed:** a fan-out task a factory bot dispatched
  (lineage origin `{kind:'bot'}`) is the bot's worker, shown on the Bots
  page only; the sidebar's task groups, the collapsed rail and the Ctrl+N
  digits leave it out — the active one too (2026-10-14: a bot's worker
  opens inside the Bots page) — and the header count never counts it. The
  Tasks line, Fleet and the phone's sidebar do not count bot workers
  either. Human, GUI and orchestrator tasks are
  unchanged.
- The glance-board rules (attention order, pin to top, fan-out nesting, the
  changed-since-you-looked dot) are in "Sidebar rows" after the Decisions
  Log.

## File tree column (Workspaces page)

Nothing docks opposite the sidebar (owner decision 2026-10-14): the bots'
rooms and 1:1s are read and answered on the Bots page only, task status and
fan-out work in Fleet (the sidebar's Tasks line opens Fleet), and Git is a
page on the rail. The one exception is not a dock: on the Bots page, a
worker's terminal or a thread opens in the page's own body, right of the
chat (owner decision 2026-10-14, layout A).

**File tree column.** The one opt-in column on that edge, beside the
panes. The agent bar's
Files button (or ⌘⇧E / Ctrl+Shift+E, or the palette) shows it; open state and
width (200–480px, drag the inner seam) persist. It is Workspaces-page
chrome: a rail page covers it with the panes, and the shortcut or palette
used from a rail page brings Workspaces forward. Its header ends in a close
button, so it can be hidden while the agent bar is off. It lists the focused pane's folder, or
that folder's git repository root when it is inside one. One seam on its
pane side, a 40px header on the pane tab strip's line, 24px rows with a chevron
and a line icon; a selected row is a `--selection` fill. Click opens a file
in an editor tab of the focused pane (proposed: a file path clicked in a
terminal opens there too, unless Settings › Terminal › "Open file links in"
says System app);
drag drops its path into a terminal;
the row menu has Open, Insert path into terminal, Copy path, Copy relative
path, and Open in Finder / File Explorer.
The header's search button opens a name filter field under it (the field
exists only while open, and folds away on Escape or when it loses focus
empty). Typing walks the folders below the root (up to 5,000 entries,
symlinked folders not followed) and shows only the matching files and
folders with the folders leading to them; the matched part of a name is
emphasised by weight, not a wash.

## Pane: terminals and work area

A pane is a terminal column plus, when it needs one, a work area.

A file dragged in from Finder or Explorer outlines the one pane that will take
it with the line a dragged pane draws for a swap (2px `--accent-blue`): the pane
under the pointer, or the focused one beside every pane. A pane that cannot take
it (an editor, a diff) shows no line and the cursor refuses, as it does on a page
that covers the panes. The window is never tinted for it, except on the Bots
page, which takes files anywhere.

```
┌ pane tab strip ───────────────┬ work strip ───────────────────── [◫]┐
│ ⠿ w1-1  Zsh  claude  [cluster]│ Example Domain   app.tsx   diff     │
├───────────────────────────────┼─────────────────────────────────────┤
│ terminal (the hero)           │ browser / editor / preview / diff   │
└───────────────────────────────┴─────────────────────────────────────┘
```

- **Two kinds of surface.** Terminals (local and remote, and the
  placeholders a mirror shows for a slot it cannot draw) keep the pane tab
  strip and draw in the left column. Browser, editor, preview, diff and board
  tabs are work surfaces and draw in the work area on the right. A pane holding only one
  kind draws it across the whole pane under one strip, as before.
- **One header line.** The work strip sits on the pane header's line, split
  where the body is split: the body's separator continues up through the
  header as the seam between the two strips. Dragging the separator moves
  both. No second header row, and no line of its own between the strips.
- **The work area comes and goes with its tabs.** It appears with the first
  work tab and goes when the last one closes; the terminals refit once each
  time. The pane cluster (split, browser, stash, zoom) stays at the end of
  the terminal strip; while the work area is expanded that strip shrinks to
  its tabs and the cluster folds to its ⋮.
- **Expand (◫).** The work strip's one button hides the terminal column so
  the work area fills the pane; pressed, it reads Show terminal. The
  terminals stay mounted and keep their size (a hidden column is a
  background tab), and the split widths come back unchanged. Picking a
  terminal tab restores the split. Pressed state is `--selection-emphasis`
  (`ui-icon-btn-active`), never colour.
- **Which tab is shown.** Each side shows its own tab: the focused one when
  focus is on that side, otherwise the one it last showed. Focusing a
  terminal never swaps the page beside it.
- **One accent per pane.** The accent bar marks the active tab on whichever
  strip holds the pane's focus; the other strip's active tab keeps the quiet
  bar.
- **Terminal scrollbar** (owner-approved 2026-11-30). A terminal shows the
  thin 6px scrollbar the rest of the UI uses, in `--bg-surface`
  (`--bg-overlay` on hover). While the pane has scrollback it does not
  auto-hide. It is not drawn when there is nothing to scroll: an empty or
  cleared shell, or a full-screen program (vim, less, htop, Claude Code
  fullscreen) on the alternate screen, which has no scrollback. It comes
  back when the program exits.
- **Preview tab.** An image or PDF opened from the file tree is a read-only
  preview tab, not an editor tab. Its header is the file name, its path and
  three actions (open in the default app, open the folder, copy the path); its
  footer is the file's facts on the left and one zoom toolbar on the right
  (− / zoom % / + / Fit, plus the page field for a PDF). The wheel scrolls;
  Cmd/Ctrl + wheel zooms around the cursor; there is no click-to-zoom. It
  opens fitted, never above 100% for an image. When the file changes on disk
  the view updates in place, keeps its zoom and position, and never takes the
  focus. A half-written, damaged or deleted file leaves the last good version
  up with one line of `--attention-text` in the footer; that line is state, so
  it is the only colour on the tab. Transparency shows on a checkerboard drawn
  from the theme.
- **HTML preview.** An `.html` file opens rendered in the same preview tab,
  in a sandboxed page that never runs in the app. The footer carries the
  page's one network control, `Offline` until pressed (`Network on`,
  pressed state as above), and a held link: a page never navigates away or
  opens anything on its own; a link it tries to open shows in the footer
  with an Open button. The header adds View source, which opens the file
  as text. A change in the page's folder reloads it in place, keeping the
  scroll and the focus.
- **Board tab** (company mode). One per company workspace, opened from the
  row menu's Open board beside the CEO's terminal (in the active pane while
  the seat is vacant). Top to bottom, 16px sides: the workspace name (16px),
  the mission (`--text-sub`) and the standing orders (muted, three lines at
  most); then muted 11px headings over `--stroke`-divided rows. **Waiting on
  you** (jobs to or from the company that need the owner), **To hand out**
  (see below), **Seats** (every
  pane, the CEO first: status mark, the muted CEO word, the title, the
  coordinate; muted `Owns <role>` when the pane has a role, its open jobs, a
  needs-you one in `--attention-text`, and a muted `Next:` line; then the
  company's seats on other PCs, see below), **Handed out** (open jobs sent to
  other workspaces, or to panes on other PCs that are not the company's
  seats, named by their alias), **Not on a seat** and **Log**
  (finished jobs, newest first, the last ten however old). A section with nothing in it is
  not drawn, Seats and To hand out aside; a pane with no agent keeps its seat with a muted
  `No agent in this pane` under its title, and the coordinate gives way
  before the title in a narrow pane. A seat row focuses its pane. One muted
  closing line says work sent to fan-out workers is not shown yet. Jobs are the delegated-work tickets Fleet lists; the board adds no
  colour beyond the status marks and needs-you. Dissolve company closes the
  board tab; a pane holding nothing else keeps it, saying the workspace is no
  longer a company. A pane with a board can be stashed (the board keeps no
  state of its own), and while the board is the active tab Fleet still reads
  the pane by the terminal beside it.
  - **Seats on other PCs** (owner-approved 2026-11-01, mockup round for
    other-PC seats). A seat on another PC is every active link from the CEO
    pane to a pane on a paired PC that this side may send work over; nothing
    is stored for it, and a link that ends drops it (its open jobs go back to
    Handed out). After the panes, one row each: status mark (running while it
    holds an open job, else idle), the name in the title weight (the link's
    label), muted `on <PC>` where a pane shows its coordinate, then its open
    jobs and `Next:` as for a pane. A job it reported back reads as the muted
    `Reported to CEO`, never needs-you, and Waiting on you and Log name its
    jobs by the seat. The row is not a button: there is no pane here to
    focus. An ask the CEO pane made follows with a dashed muted ring, the
    asked name in `--text-sub`, `on <PC>` and a muted `Waiting for <PC> to
    approve · asked <age>` (or `<PC> is offline; the ask waits until
    <time>`); an ask that ended without a seat stays a day as a muted
    `Not started: <why> · <age>`. While the company has a CEO pane, quiet
    underlined text links (`--text-sub`, a `--line` underline) end Seats:
    **Add a seat on this PC…** (owner-approved 2026-11-01, PR 5 plan; see
    "Company row") and, beside it, **Add a seat on another PC…**.
  - **To hand out** (owner decision 2026-11-02, insight 163; placed after
    Waiting on you and before Seats provisionally, until the board's
    direction is chosen, so it is one self-contained section). The open To
    hand out items (see "Fleet page") whose folder is the company's (the one
    it was made in when that is an absolute path, else where its CEO works,
    the CEO pane's active terminal first) or inside it, newest first,
    under `To hand out N`. A row each: the hollow `--text-muted` ring, the
    title, then a muted line with the agent it asks for (`--text-sub`, or
    "any agent") and who added it and when ("Added by #ceo · 3h"; a pane of
    this company is named without its workspace), and on the right a quiet
    muted **Hand out…** (in a narrow board it wraps onto a line of its own,
    so the title truncates last) that opens Fleet's Hand out… popover anchored to the
    row, where the company is offered as its CEO. The popover keeps its own
    width inside the window, past the edge of a narrow board; it follows its
    row when the list changes, and a scroll of the board or the board going
    out of sight closes it. Under the rows, the quiet underlined **Add a task…** (Fleet's add
    form in place, the company's folder first; Escape cancels) and the muted
    line "Items for `…/a/b`, this company's folder. The CEO picks from here
    too." (the folder in mono as its last two segments, the full path as its
    tooltip). With no items the section is one line, the heading with no
    count and Add a task…: an exception to "a section with nothing in it is
    not drawn", as Fleet's list makes, so a company can start one. A company
    with no folder draws no section. The list is read only while the board
    is shown. A job picked from To hand out reads a muted "From To hand out",
    plus `PR #N · checks …` once it has a PR, under the job on its seat and
    in the board's job rows (Waiting on you, Handed out, Not on a seat, Log).

## The one-boundary rule

**Each element draws at most one boundary, and adjacent elements share it.**

- One seam per edge: the sidebar and the body share one 1px `--stroke` seam
  from the titlebar down; the pane border lands on the titlebar, sidebar and
  file tree seams instead of beside them; the pane tab strip and the file
  tree header end on the same line.
- A fill **or** a hairline, never both: user bubbles are fills without a
  border; composers are a hairline without a fill (the chat view's and the
  Bots composer are a fill without a hairline); Fleet cards and selected
  rows are fills; the sheet is an edge plus a faint shadow.
- No boxes inside boxes: no inner card around a selected workspace's agents,
  no doubled container in a column, no dividers between toolbar buttons, no
  rule under the chat session header.
- A boundary that only appears on demand stays hidden until then: the
  sidebar's filter field appears from its button and folds away when empty.
- Before adding a line, ask which existing line it duplicates.

## Colour grammar

Colour carries **state only**. Surfaces, controls, selection and hover are
always neutral (the fill ladder).

- **Exception: bot identity colours** (owner decision 2026-10-14).
  On the Bots page a bot's Mochi character, its name above its run and its
  `@name` mentions wear the bot's own colour, so bots are told apart at a
  glance as in the reference messenger. The identity palette
  (`BOT_IDENTITY_HUES`) holds blues, indigo, violets, purple, magenta, cyan
  and a slate — never red, orange, yellow or green, which keep error,
  needs you, caution and done — and each hue is mixed 72% with the look's
  `--text-main`, so it darkens on light looks and lightens on dark ones
  and reads as text on the page; a Mochi character's body wears its slot's
  hue unmixed (2026-10-16). The one surface it tints is the owner's bubble in
  that bot's 1:1 (owner decision 2026-12-31); it fills no row or control and never
  marks a state. A removed bot keeps its colour, picture and name on the
  messages it wrote, its name followed by "(removed)".
- **Agent identity colours** (owner approval 2026-11-03, agent marker
  mockup). The second exception: the one place colour identifies an agent
  rather than a state. While agents drive other apps, each one's halo, name
  pill and pointer on screen wear its own colour, and its pane wears the same
  colour, so a marker on screen ties to a pane. The palette
  (`AGENT_MARKER_COLORS`, `shared/computer/agentMarker.ts`) is ten fixed
  fills on every look; slot 0 is the attention orange, so a lone agent looks
  as the single overlay did. Red is left out (error), and every fill carries
  dark ink (`AGENT_MARKER_INK`, ≥ 4.5:1). In wmux the colour is only an 8px
  filled dot, no border, named "Computer use color": before the title of the
  pane's tab, and before the name on its workspace's sidebar row (one per
  marked pane, at most three, then a muted "+N"), drawn once the pane has
  used computer use. Needs you stays a ring, so a slot-0 dot does not read as
  a question. The palette is used for nothing else: never a state, a surface,
  a row or a control.
- **Sidebar and pane marks** — shape first, colour second, one shared helper
  (`AGENT_STATUS_ICON.mark`): running = filled muted dot · needs input =
  `--attention` ring · error = red ✕ (SVG) · complete = muted check ·
  unconfirmed = hollow `--accent` ring · usage-limit hold = muted clock ·
  provider wait = the same muted clock, named "Waiting (provider)" ·
  idle = no mark. Selection is never painted as a status. The collapsed
  rail draws the same marks (`StatusMarkView`), never text glyphs, and names
  each workspace `name, status` for assistive tech.
- **Resume chip.** A pane whose agent has ended offers "↩ Resume Claude" in its
  tab strip's flow, beside the other chips, never over the tabs; a narrow pane
  shows the arrow only. Its panel opens under it like the usage-limit card, and
  closes on Escape, an outside click or a resize.
- **Usage-limit chip and card** (owner handoff 2026-10-22).
  - **The chip.** A pane held at its provider's usage limit shows one chip in its tab strip's flow, never a new row, so the terminal does not shrink: a muted clock, "Limit" and "resets 3:16 PM · 2h 4m", then Resume once the reset has passed, and ×. The clock wears `--accent` only while the pane will resume on its own, since that is when the system acts. Clicking the chip opens the usage-limit card.
  - **The card.** It is a padded popover anchored to the chip and placed with `placePopover`, and it closes on Escape, an outside click or a resize. It opens by itself once per limit, and only for the pane in front. It holds:
    - Resume automatically when it reopens: a switch, on by default.
    - Continue on another account: shown only with 2+ accounts. One ghost button per account, then the opt-in "Always switch automatically" checkbox, which is the vendor's switch-by-quota setting.
    - Continue in another agent: shown only for agents that are installed and signed in. It opens that agent in a new tab of the same pane and types a handoff note without sending it. Under the buttons, the note itself in an 11px mono `--text-sub` block on a `--selection` fill (at most 120px, scrolling), then its length in 11px muted tabular figures. When the held agent's input holds an unsent draft, an "Include the unsent draft" checkbox (off) sits above the note and adds it. The two tabs name each other on their tooltips ("Continued in …" / "Continued from …").
    - Continue on another PC: one ghost button per paired PC that lets this one start an agent there. It is not offered from a pane whose workspace was itself started for someone, nor once the limit has reset. The "Include the unsent draft" checkbox (off) sits under these buttons too when no other agent is offered. A click asks that PC's word again; if it no longer lets this PC start an agent, a warn toast says so and nothing opens. Otherwise the card closes and the Remote page's "Start an agent…" dialog opens with a note for that PC as the prompt. Replies go to the held pane. The wait offered is whole hours that do not pass the reset, at most four. One `wmux-a2a-note` line above the form says that the note leaves this PC, is kept on the other one, and may run there unreviewed, then how many values were masked as secrets and how many paths were left out.
    - In that dialog (and on the Remote page) the prompt is sent only as shown. While a typed value would still be masked, a `wmux-a2a-note` line says how many. Send then puts the masked text in the box and asks for a review, and the next Send sends it.
    - When every account is out, one line with the earliest time one reopens.
  - **Colour.** None beyond the armed clock.
- **Continue in another agent, from the pane menu** (owner approval 2026-11-01).
  - **The entry.** "Continue in another agent…" in the pane ⋮ menu (and the header's right-click menu), after Continue on another account and before Rewind, on a terminal whose agent wmux knows; never in a shadow workspace.
  - **The dialog.** A `Dialog` 400px wide: the title, one description line (a new tab of this pane, the note typed in, this tab keeps its session), one secondary button per other agent that is installed and signed in (one muted line when there is none), the "Include the unsent draft" checkbox (off) when the input holds a draft, then the note in the usage-limit card's preview block with its length. No primary: choosing an agent is the action. A click closes the dialog and takes the usage-limit card's path: a new tab, the note typed in, nothing sent.
  - **The note.** The same note as the usage-limit card's, written by wmux from the pane's transcript: the folder and branch, the first and latest requests, the end of the last reply, the files touched (with their uncommitted line counts), the transcript, and the draft only when ticked.
  - **Colour.** None.
- **Close to the limit, and back after the reset** (owner approval 2026-11-01, handoff mockup boards A and C).
  - **Close to the limit.** When the pane's own statusline says its account has used 90% of the 5-hour window, the usage-limit chip's place shows a muted clock, a muted "5h", the share in `--accent-yellow` and "· resets 3:16 PM" (compact: clock and share). It never opens by itself and has no ×: the pane is still working, and it goes at the reset. Clicking it opens the usage-limit card in its close-to-the-limit form: the title "Close to the 5-hour limit", one line with the share, the reset and that the pane keeps working until then, Continue in another agent (with the note) and Continue on another account (2+ accounts, without the Always switch checkbox), then one muted line that the new tab opens beside this one with the note typed in and nothing is sent until Enter. Nothing is armed, held or switched by itself.
  - **A handoff waits for the reset.** A handoff from a pane at or close to its limit is recorded on the tab it left, and a held pane's Resume automatically is turned off: the work goes on in the other tab until the owner brings it back. In the usage-limit card of a held pane, one muted line under the agent buttons says so. The two tabs carry a muted mark before their titles (an out-arrow on the tab the work left, a back-arrow on the tab it went to) whose name, like the tooltip, says "Continued in …" / "Continued from …".
  - **Back after the reset.** From the reset, the chip of either tab reads a muted clock, "Limit has reset" in `--text-sub` and "Bring back" in `--text-main` at the title weight, then × (leave the work there). It opens the bring-back card, the usage-limit card's popover: "<agent> is back", one line with the reset and since when the other agent had the work, "What <other> did" with the note wmux writes from the other agent's own transcript (the latest request there, the commits it made, the files with their line counts since the handoff, the end of its last reply, its transcript) in the preview block with its length, a "Close the <other> tab after" checkbox (off), then Stay in <other> (ghost) and Bring back to <agent> (primary), and one muted line that the note is typed into that tab, which comes to the front, and nothing is sent until Enter.
  - **Colour.** The share in `--accent-yellow` (caution) while close to the limit; nothing else.
- **Waiting (provider).** Shown while a Codex pane's own retry row says it is waiting on the provider (Reconnecting… N/M, Server is busy): the sidebar row and roster, Fleet and the pane read "Waiting (provider)" with the same muted clock and grammar as Waiting (usage limit), and the pane is neither running nor needs you. In the pane it takes the usage-limit chip's place in the tab strip: the clock and the words, nothing to click. It clears when Codex resumes. No action is attached; a usage limit on the same pane wins.
- **Stuck-turn chip and card** (owner approval 2026-10-25).
  - **The chip.** A pane whose Claude turn the daemon reads as stuck (no transcript progress, no tool in flight, nobody asked) shows one chip in its tab strip's flow beside the usage-limit chip: the word "Seems stuck" in `--accent-yellow`, nothing else coloured. It shows only while the stall lasts. Clicking it opens the card.
  - **The card.** The usage-limit card's popover (`placePopover`; Escape, an outside click or a resize closes it): one line saying how long nothing moved and that wmux never stops a turn on its own, then Stop and prefill (secondary) and Keep waiting (ghost). Stop and prefill interrupts the turn and puts the last prompt back into an empty input, unsent. A stop that fails keeps the card open with one line.
  - **The sidebar.** The agent row's trailer reads "Seems stuck" in `--accent-yellow` in place of the live activity. The running mark and the status word stay; no new status mark, never the attention orange.
- **Paused chip and card** (owner approval 2026-12-08, D6).
  - **The chip.** A pane whose process tree is paused (by the owner, or by auto-pause at critical memory pressure) shows one chip in its tab strip's flow where "Seems stuck" sits: a pause glyph and `Paused · 14 GB` (the tree's size when last read; `Paused` alone without one) in `--text-sub`. No colour: a pause is a state the owner chose, not an error or a warning. Clicking it opens the card.
  - **The card.** The usage-limit card's popover (`placePopover`): "Paused by you" or "Paused automatically at critical memory pressure", one line (how many processes are stopped and what they hold, that pausing does not free it, that typing is ignored until it resumes while messages to the pane wait), then Resume (primary), Stop the tree… (secondary) and Close (ghost). Stop the tree… asks first in the card ("Stops everything under the shell; the pane and its scrollback stay"). wmux never resumes a pane on its own.
  - **The sidebar.** The agent row's trailer reads "Paused", muted, in place of the live activity (ahead of "Seems stuck"). No new status mark.
- **Hand to bot chip and card** (2026-12-09, PR-17b).
  - **The chip.** A pane the owner handed a bot (shared/botHand.ts) shows one chip in its tab strip's flow beside the other state chips, never a row of its own: the bot's 14px avatar, then "Watching" in `--text-muted` or "Typing" in `--accent-yellow` (caution: another hand can type here). The tooltip names the bot, the level and the end time.
  - **The card.** The usage-limit card's popover (`placePopover`; Escape, an outside click or a resize closes it): "{Bot} can type here until 15:00" (or "can read this pane"), at Drive the last message the bot sent and its time (muted, three lines at most, and "still in the prompt, not sent" when a send was pasted but not entered), then Take back (primary), 30 min more (secondary) and Close.
  - **Colour.** Only the Drive word, `--accent-yellow`; Watch is muted. The avatar wears the bot's identity colour as everywhere else.
- **Held chip** (2026-12-11, orchestrator decision under the owner's delegation). A message wmux holds until a busy pane can take it shows one chip in the tab strip's flow beside the Paused and Hand chips: `3 held` in `--text-sub`, nothing else. No colour: wmux types the messages on its own and nothing waits on the person. On the target pane the tooltip reads "3 messages wait to be typed here; wmux types them when the agent can take them."; on the tab that sent the task (its task names that pane, and that tab when it records one, as the sender) it reads "Waiting for <receiver>", or "Waiting for the other pane" with no receiver name. A tab with both shows one chip, `2 held · 1 sent`, with both tooltips. A task with no sender pane shows no chip there. A label, not a control: nothing to click. It shows for the active tab only, like the other chips.
- **Hand to bot… dialog** (2026-12-09, PR-17b). From a terminal tab's pane menu (that pane ticked) and the workspace row's menu. A 480px `Dialog`: one description line; Bot (`Select` of bots that are on); the workspace's terminal panes as checkbox rows (name, muted mono `#tag`), each ticked row with a Watch / Drive `Select` (Drive disabled, with its reason in the option, where main says the pane cannot take a typed message: no agent, prompts bypassed, pointer only, or its launch could not be checked; a pane already handed names its bot and is not tickable); Until (`30 minutes`, `2 hours`, `Tonight, 23:59`; 2 hours by default, 30 minutes once any pane is at Drive); one plain `--text-sub` line while Drive is picked; then Cancel and the primary "Hand over". No colour.
- **Needs you is the attention orange everywhere** — the sidebar ring, hairline,
  labels and counts, the collapsed rail's mark, the rail badge and dot,
  and Fleet's Needs you chip, section dot and row word —
  so one state never wears two colours (and a white-accent look still reads
  it). One orange hue family (≈21–29°), its own value per look
  (`ATTENTION_COLORS` in `themes.ts`, emitted into each look's block in
  `globals.css`): `--attention` is the vivid fill for marks, dots and
  the badge (≥ 3:1 on the page and sidebar, and on a needs-you row's
  `--selection-subtle` / `--selection-hover` fill); `--attention-text` carries words
  and counts (≥ 4.5:1 on page, sidebar, row fill and frame — on light looks a
  darker orange of the same hue); `--attention-ink` is the badge's digits
  (≥ 4.5:1 on the fill); `--attention-hairline` is the needs-you row's
  border, the fill mixed toward transparent at the lowest per-look
  percentage that still reads at 3:1 on the row's fills and the column
  (`ATTENTION_HAIRLINE_PERCENT`, 54–98%; the one sanctioned mix). Otherwise
  never a color-mix; never the caution yellow
  (`--accent-yellow`, which stays for warnings) and never the error red.
- **Fleet list** — a row's dot takes its status colour, the sidebar's grammar
  (see Fleet page); a ticket's dot takes its ticket state.
- **Diff counts** are green `+N` / red `−M`; red is otherwise reserved for
  errors and destructive actions.
- **The accent** marks selection edges and underlines (per the look's
  knobs), focus rings, links and the running column. It is never an area
  fill; the one solid fill per surface is the
  primary button (`--primary-fill`, white on dark looks, ink on Paper, the
  accent on Graphite and Amber Line).
- **No washes.** A row that needs you is a 1px solid `--attention-hairline`
  border (a quiet attention-orange hairline, not a dash; 2026-10-07) over a
  fill one step below the selection (`--selection-subtle`; `--selection-hover`
  on hover), not a red wash; the 1px transparent border is reserved at rest so
  a row never shifts when it starts asking. Selection wins: a selected row
  that needs you takes the `--selection` fill and a 1px `--accent` ring
  outside the hairline. A nested task row draws no box of its own (no
  hairline, no fill): its mark and its question line say it. The hairline
  means a question or an approval waits on you: an open approval, permission
  or AskUserQuestion dialog, or a turn that ended on a question in its
  closing message (`pendingQuestion`). A turn that finished with no question
  draws no hairline; it shows the done dot until its workspace is viewed. The Attention blink
  pulse (Motion) is a momentary opacity overlay, not a resting wash.
- **Attention renditions:** one event is drawn at most twice: the evidence
  row (the sidebar row, its hairline and its "Needs you") plus one global
  count, the rail's Fleet badge. The titlebar carries no Needs you count, and
  needs you raises no in-app toast (other notifications still toast; while
  the window is out of focus the OS notification still fires, since neither
  rendition can be seen). One state, one word: "Needs you" in the sidebar,
  Fleet and the notification panel. The notification panel is opened on
  demand and keeps the record; a needs-you row there names the workspace and
  agent and says what it asks — the question while it still waits, or plainly
  that no question text came — never the state word twice. Its focused row is
  the neutral `--selection` fill with the accent focus ring, never the OS
  focus colour.
- **No dead gauges:** a count, chip or column at zero is not drawn.

## Typography and density

- **Face:** the look's UI face (`--font-ui`: Geist, IBM Plex Sans or
  Figtree; the platform UI font for the earlier themes). **Monospace only
  for code, paths, activity lines and terminals** — a mono line means
  machine evidence, a sans line means someone talking.
- **Chrome base: 13px / 400**, emphasis **500** (`--title-weight`; the Bots
  page has its own larger type, see Bots › The look); no
  uppercase or tracked labels in chrome except a look's group labels
  (Graphite's sidebar group heads, via `--group-case` / `--group-track`).
- **Scale:** 11px metadata, chips and footers · 12px Fleet detail and
  secondary controls · 13px rows, tabs, menus, body · 14px
  composer input (the chat view has its own scale) · 16px page and dialog titles (`--text-display-size`);
  Settings has its own calmer scale (see Settings under Component rules).
  Tabular figures for counts, durations and diff stats.
- **Icons** cap at 16px in chrome (19px on the rail); wmux's own icon set
  (`icons.tsx`), never emoji.
- **Density:** the chrome module is **40px** (titlebar, pane header, file
  tree header, resume row, section headers). Sidebar rows are a title over one
  13px meta line; controls are 24–28px tall;
  every interactive element keeps a hit area of at least 24×24px. Base unit
  4px.
- **Radii:** 6px controls (or the look's `--chip-radius` for chips and
  segmented tracks) · 10px cards, selected pills and panels · 12px sheet and
  popovers · 16px dialogs · full round for dots and count badges.
- **Elevation:** three levels only — flat (tone), the sheet's faint shadow,
  and one floating shadow for popovers (`--shadow-popover`) and dialogs
  (`--shadow-modal`). No bevels or inset highlights.

## Selection, hover and active tab

- **Hover** is `--hover-fill` (text 5%) on rows, rail items and icon
  buttons. Accent never appears on hover alone except on links.
- **Selected** is one soft `--selection` fill, drawn the look's way:
  `fill` (Tint, Paper, Graphite), `fill-ring` (Zinc: fill plus a 1px inset
  ring), or `left-bar` (Amber Line: a 2px accent bar on the left edge). One
  selected thing per list; selection is never a status colour.
- **Active tab** (pane tabs, work strip tabs): a square-bottomed cell joined to
  the body and marked by **one straight 2px bar on the strip's line** — the
  accent in the focused pane, a quiet tone elsewhere. Looks with
  `--tab-underline: 2px` draw that bar as the accent underline on every
  active tab. No full-width focus line under the strip; focus shows as a
  stronger strip line. Inactive tabs are 50% text with a hover fill.
- **Pressed / open** controls (a chip whose popover is open, an active icon
  button) use `--selection-emphasis`, never colour.
- **Focus rings** are the accent; keyboard focus is always visible.

## Component Rules

- **Tool calls render as flat mono log lines,** never boxed chips: status
  glyph + tool name + one-line arg summary + right-aligned jump link (muted
  at rest, accent on hover). The chat view is the exception (Chat view).
- **Every claim is one click from its evidence:** anything referencing a
  pane gets a jump affordance.
- **Buttons:** primary = solid `--primary-fill` / `--primary-ink`, one per
  surface, on the action that unblocks the user first. Secondary = 6px,
  `--line` hairline, 12px label, hover `--hover-fill`. Destructive = red
  text and hairline, solid red only on a final confirm. Icon buttons are
  26–28px squares.
- **Chips** (composer pickers, Schedules composer, model, and, outside
  Moa's panel, the orchestrator mode): 26px, `--chip-radius`, no border, `--selection` fill,
  `--selection-hover` on hover, a chevron that turns when open. AI-directed
  actions (fan-out) stay neutral at rest.
- **Composer:** one box with a `--line` hairline (`--line-strong` focused)
  and no fill; input on top, a toolbar row under it with chips and a solid
  26px send. The channel and orchestrator composers share it.
  The chat view has its own (Chat view). Moa's composer sits directly on the
  panel fill with no footer frame (one field, one border, send inside); its key
  hint shows only while the field is focused and empty, or when the field is
  disabled and the hint says why.
- **User bubble:** a content-10% fill, no border, full round on one line and
  12px when it wraps. Assistant prose has no bubble. Each recorded turn ends in
  a muted receipt: check, duration (when the transcript carried both times),
  clock time, copy. The chat view has its own (Chat view).
- **Popovers** 12px, `--line` hairline, `--shadow-popover`; menu rows 6px.
- No emoji glyphs in chrome; status marks are icons, not text glyphs.
- **Agent verbs** stay one workspace-spanning bar overlaid on the grid's
  bottom edge and revealed on approach (2026-08-18); it takes no layout row,
  so no PTY is resized when it appears. It holds Files (the file tree
  column's toggle) · Snippets · Rich Input · Schedule · Rewind, then Multi
  Task and the pin (2026-10-15); a verb that duplicates another home does not
  get a button. Rewind is the one exception (2026-10-25): it also stays in the
  pane ⋮ menu, and the button shows only while the focused terminal runs
  Claude, disabled mid-turn with the reason as its tooltip.
- **Dictation** (voice to text on this computer; one dictation at a time
  across the app):
  - **Composer mic.** The Chat view and Bots composers carry a muted mic
    icon button just before send, in the composer's own icon-button style.
    One click records; the next stops and transcribes. The text goes into
    the box at the caret (over a selection) for the owner to edit, and is
    never sent by itself. Recording: the button reads pressed
    (`--selection-emphasis`, never colour) with a 6px filled `--accent` dot
    and the elapsed `m:ss` (11px, tabular) beside it; the dot is a live
    state, never the error red. Engine starting or transcribing: a quiet
    spinner in place of the mic, the button disabled. While another input
    dictates, the mic is disabled. Esc cancels a recording wherever focus
    is; nothing is written.
  - **Consent.** The first use opens one dialog (Dialog anatomy) before
    anything is fetched: the size (about 80 MB), the source
    (`huggingface.co · onnx-community/whisper-base` in `ui-code`, and the
    pinned revision), the licence (MIT), where it is kept (this computer,
    wmux's data folder) and that audio stays in memory and is never stored
    or sent, as one grouped-rows container. Not now (ghost) and Download
    (the primary). While it downloads: a neutral 4px progress track
    (`--selection` track, `--text-sub` fill), "N MB of M MB" and Cancel
    (secondary), no primary and no ×. When the model is ready the dialog
    says to press the mic or the shortcut again; no recording starts by
    itself. A refused microphone is a toast that says to allow it for wmux
    in the system's privacy settings; any other failure is a short toast.
  - **Terminal panes** get no header button: the pane cluster keeps its
    five buttons. "Dictate into this pane" is a rebindable shortcut
    (⌘⇧S / Ctrl+Shift+S, a toggle: press to start, press again to stop)
    and a command-palette entry of the same name. The text goes to the
    focused pane as a bracketed paste with no Enter (lines joined with
    spaces when the app has bracketed paste off); a pane in Chat view takes
    it in its composer. While a pane is dictated into, a chip floats in its
    top-right corner: `--bg-surface` fill and the popover shadow, full
    round, 11px — dot, "Dictating 0:05", muted "Esc to cancel"; a spinner
    and "Transcribing…" after. It takes no layout row (the PTY is never
    resized) and lets the pointer through.
- **"Show as chat"** (owner decision 2026-10-24):
  - **Which chat it is** has no label (owner spec 2026-12-31). Chat 1, which
    follows the agent in the terminal, carries an info mark at the right of its
    progress row, "Terminal-linked chat" and what that means in its tooltip and
    accessible name. It cannot answer an approval, so its note reads "Waiting
    for your approval." with an Open in Terminal link.
  - **First-start question.** The pane header's Terminal / Chat switch is
    labelled "Show as chat". The first time Claude or Codex runs in a pane,
    a card floats in the terminal's top-right corner (`--bg-surface`, the
    popover shadow, 12px radius, `--line` hairline; no layout row): "Show
    this as a chat?" with Keep terminal (ghost) and Show (the primary). The
    answer is kept per agent and never asked again; Show turns the chat view
    on and switches that pane. A user who already had the chat view setting,
    on or off, is never asked and keeps the value; changing it in Settings
    ends the question for every agent.
- **Continue in chat** (macOS and Linux): a "Continue in chat" link beside
  Open Terminal in chat 1's progress row (a terminal Claude at rest) and on
  chat 2's handed-off notice (its Claude exited). It opens a confirmation
  `Dialog` that names the processes the stop ends ("node (MCP server)") and
  says that one that already left Claude's tree keeps running. No colour.

### Chat view

A pane shown as a chat (chat 2, `components/ChatV2`). Prose on the page, one
flat fill, one control (owner decision 2026-12-31). Sizes and gaps are the
`--cv2-*` tokens on `.wmux-chatv2` in `ui.css`, and set nowhere else.

- **Type.** Answers 16px on a 27px line, paragraphs 14px apart, headings
  21 / 19 / 17px. The prompt, the composer and buttons 15px; work lines, notes
  and tables 14px. A 664px column shared by text and composer; 12px between the
  rows of a turn, 32px above each prompt.
- **Fill.** The prompt bubble (20px radius, at most 74% wide), code (13px mono
  on 21px, 18px radius, file name and Copy above it), cards and the composer
  share `--cv2-fill`, with no border. Answers have no bubble. Quiet words are the
  view's own `--text-muted`, 4.5:1 or better in the five looks.
- **A settled turn is one sentence** under its prompt: how long it worked and
  the most telling thing it did ("Worked for 1m 12s · edited 2 files ›"), then
  failures in red. No mark. Click opens the work; the model, the time and Copy
  show on hover or focus. Only the answer and the turn's own notices, plans and
  images stay open. The running turn stays open with its live line below; while
  the turn waits on the owner the card says so and that line goes.
- **Work lines.** An unbroken run of calls is one sans sentence ("Read 3 files,
  edited 2, ran 1 command"), the running call named after it; a single call
  shows its own line. Mono only for the command, path or pattern; paths are
  relative to the chat's folder. At most one muted check per run, red for
  failures; stopped and denied calls are counted apart, never as done.
- **Composer.** A pill on the fill, 52px high, a ring only on focus: attach,
  text, the settings control, mic, and one round button that is Stop (neutral)
  while a reply runs and nothing is typed, else Send. The text takes a row of its
  own when it does not fit (a 20px-radius box then), and always under 520px. `/`
  opens commands and the agent's skills. Queued messages wait as rows above it,
  with Edit and ×.
- **The settings control** reads "model · permission" (a new chat's agent and a
  chosen effort too). Its popover holds agent, model, effort, permissions, the
  folder, Continue in Terminal, and Stop while a draft is typed. **The
  permission words are always on screen:** the model's name is cut, then
  dropped, before they are. "Runs without asking" is red with the warning mark.
  What cannot change now is shown there as text or disabled; a Codex chat always
  asks and runs its own default model.
- **An approval** is a filled card (20px radius) pinned on the composer, one at
  a time ("1 of 3"): "Needs you" in `--attention-text`, the question (15px,
  600), the whole request raised to the page's colour, one line of warning when
  there is one, then Deny on the left and Allow on the right, 44px high, sharing
  the width. The request is shown as it will run: a command apart from what it
  runs with, an input by its fields under small muted names, a character nobody
  would see as its code point, a line end of a command as a small muted ↵ (a
  wrapped line has none). A file's path and the short fields stand above the
  long ones. The text takes up to half the pane (420px at most), then scrolls.
  **The right button is never a dead end.** An ordinary request can be allowed
  with lines still below; "12 more lines below" under the text says so, in the
  main text colour, and scrolls when pressed. Where the end counts the button
  says "Read to the end": one press loads the rest and goes there, then the same
  button is Allow, after the press delay again. The end counts for a request too
  long for the card, a red one, a connector call, a permissions request, a
  change of several files, a command or an edit with more than its usual
  options, one that is not known to be complete, a text with hidden characters
  or a wide gap, and any request where the card has room for fewer than six
  lines;
  the notes and warnings always have to be on the screen. A failed load is one
  line above the buttons and "Try again" on the button. Deny never moves. A request that
  may not be complete says why. Details holds the folder and the keys. Orange is
  never a border. A destructive command, one that runs outside the sandbox, or a change to a
  file that runs by itself (a git hook, an agent's settings, a CI workflow)
  warns in red, its Allow is red on a light red fill, and Deny is the solid
  default. The composer stays under it: from the card, the transcript or an
  empty composer Esc denies and Cmd/Ctrl+Enter does what the right button does,
  except that a red request has no allow key. Buttons wait a moment before they
  take a press, and a key held down is none; an answer leaves
  a muted receipt on its row. A question from the agent has the same grammar in
  the transcript, its options as filled rows.
- **An error** is one readable line with a red cross, the raw text behind
  Details, and Retry on the last one.
- **Header.** On a chat pane the Terminal / Chat switch sits on a track and the
  pane's actions fold into its ⋮, which keeps their room so the switch stays in
  place. That the chat is a "Chat only" one is in the switch's tooltip and
  accessible name. Terminal panes keep their header.

### Dialogs & forms

Build every modal, popover and settings row from `src/renderer/components/ui/`
(`Dialog`, `Button`, `Field`, `Switch`, `Checkbox`, `Select`,
`SegmentedControl`, `Badge`, `Input`, `MediaPreview`) rather than hand-rolled
inline styles. Surfaces are **quiet**: neutral fills, low-contrast hairlines,
one soft floating shadow on the panel only, no bevel.

- **Dialog anatomy:** backdrop `--backdrop-modal` at `--z-dialog`; panel
  `--bg-base`, 1px hairline, 16px radius, `--shadow-modal`; 24px padding and
  12–16px between groups. Header = the 16px title + optional 13px
  `--text-sub` description + a 32px close ×. Body scrolls; Footer is a
  right-aligned action row with no divider. Focus is trapped while it is
  inside the panel, comes back if a re-render drops it, and returns to the
  opener on close. Escape closes the top-most dialog only, never mid-IME,
  and never reaches what is underneath.
- **One primary per surface.** At most one solid primary per dialog state,
  chosen by what unblocks the user first. It sits last in the footer, or —
  when a listed status needs an action — in that row's notice action. Every
  other action is secondary, ghost (dismiss / skip) or destructive. A
  disabled or in-flight action is never the primary; a state with nothing
  to do has none.
- **Grouped rows:** a list is ONE rounded container (12px, hairline) with
  inner hairline dividers, not a boxed card per row. Each row is icon +
  13px label + optional 11px muted secondary line.
- **Notice row:** icon · title + one-line description · vertical hairline ·
  action on the right, where a status needs an action.
- **Field row:** 13px/500 label + 11px `--text-sub` description on the left,
  control on the right (`inline`) or underneath (`stacked`). The row wires
  the label and `aria-describedby` into its control. Settings overrides this
  recipe on its own page only (below); dialogs keep it everywhere.
- **Controls:** switches and checkboxes are neutral (dim when off, a light
  track with a dark knob when on); segmented controls are a `--chip-radius`
  track with the active segment on `--selection`; inputs use a `--line`
  hairline and the accent focus ring. Badges are neutral by default; success
  / warning / danger tint the text and hairline only.
- **Type:** the look's face inside surfaces. Mono only for machine evidence
  (`ui-code`), never for a whole dialog.
- **Media:** a feature explained in a dialog or the tour may show a short
  muted loop (`MediaPreview`, WebM ≤ ~6 s, ≤ 500 KB) in a fixed 16:10 frame;
  under `prefers-reduced-motion` it shows the still poster and never plays.

### Settings

Settings is a page (the titlebar gear), built from the Dialogs & forms
primitives plus `Settings/SettingsLayout.tsx` (`SettingsSection`,
`SettingRow`, `SettingNote`).

- **Information architecture** (owner-reviewed, 2026-09-24). Tabs, in nav
  order: General · Appearance (theme, interface, sidebar, panes, agent
  toolbar) · Terminal (font and cursor first) · Keyboard · Notifications. Group
  **Agents**: Claude Code · Accounts · Factory · Roles & fan-out ·
  Token usage · Browser · Computer use. Group **Connections**: Remote & phone · LAN (the LanLink and A2A listener switches, and a link to the Remote page where PCs are paired and removed). Then
  About. Each tab answers one question; a setting lives on exactly one tab
  and the search catalog (`settings/catalog.ts`) names that tab. Retired tab
  ids resolve through `resolveSettingsTab` (Orchestrator, Agents and Moa all
  open Factory, the agent factory's tab).
  Roles & fan-out's **Under memory pressure** row (new agent spawns) is
  followed by **The pane freezing the machine** (Warn only, the default, or
  Pause it automatically: at most one pane per episode of critical pressure,
  never resumed for you); not shown on Windows.
  Roles & fan-out ends with **Custom agents**: agent CLIs wmux does not
  know, defined by the user and offered to roles and fan-out rows.
  Roles & fan-out's A2A execution section holds **Task
  supervisor**: one settings select, None (the default) or one open
  workspace, whose agents may list and cancel other workspaces' tasks. A
  grant naming a workspace that is not open reads as None. A refused change
  shows one `danger` note under the row and then the value main holds; a
  grant that could not be stored adds one muted note. On Windows the select
  is disabled at None with one muted note that it is not available there
  yet. No colour.
- **Theme picker:** visual cards whose thumbnails show the look's face,
  chip shape and selection style; selected by a neutral outline + check.
  wmux's own looks (Tint, Zinc, Graphite, Paper, Amber Line) come first;
  every other built-in theme and Custom follow under a "More themes"
  heading in the section-heading style, each group in its usual order, all
  in one radio group and never collapsed.
  Above the cards, a Mode row (segmented Light · Dark · System) leads one
  rounded group; in System mode a Light theme and a Dark theme row follow
  it, each a select listing only that polarity's themes. A card fills the
  slot of its own polarity: in Light or Dark mode the mode moves with it, so
  picking a card shows it as before; in System mode it shows when the OS
  matches.
- **Type scale** (2026-10-15, calmer than the chrome scale). Quietness
  comes from weight and size, not a dimmer colour: descriptions, notes,
  inactive nav labels and every heading below the page title are
  `--text-sub`, the look's secondary-text token, and labels are regular
  weight.
- **Nav:** 14px/400 icon + label rows, 32px tall, 14px `--text-muted` icons,
  `--text-sub` labels; group headings 12px/400 `--text-sub`, sentence case.
  Hover is `--hover-fill`. The selected row follows the look's own
  selection treatment (`--selection` fill plus `--select-ring`) in
  `--text-main`: a selection fill on most looks, and Amber Line keeps its
  2px accent bar.
- **Page:** one centred column (680px max, 32px top padding); the tab's
  name as a 22px/500 title, 24px above the first section; sections 32px
  apart, each a 13px/400 `--text-sub` sentence-case heading over ONE
  rounded container of rows.
- **Row:** a 14px/400 label over a 12px `--text-sub` description line on the
  left, control on the right; rows are 48px minimum with 8px × 14px padding.
  Overflowing copy clamps to one line with a 14px info (ⓘ) button after it
  that shows the full text on hover, keyboard focus or click; Escape closes
  it. Status words are Badges. At most one primary per tab.
- **Accounts: idle rise** (2026-12-04). When a Claude account's 5h or 7d
  usage rose while no wmux Claude agent was working on that account, one
  short 11px `--text-sub` line on its own full-width second line of the
  row (from the name column to the end) says so in plain facts: "5h +12 pts
  02:10–04:40 with no wmux agent working"; its tooltip says exactly what was
  checked and that usage from outside wmux is possible. Then an underlined
  "Copy details" in `--text-main` copies a plain-text report (caveat
  included) for a bug report. The default login, which has no
  row, gets the same line as a section note. No colour: it is a record,
  not a warning, and it never names a cause. Shown for 7 days.
- **Remote & phone: Phone notifications.** Without a relay, one quiet row, "No relay is set", with Steps (ghost) and Enter a relay… (secondary):
  nobody is asked for one anywhere else. With one: the switch, the relay's
  address with Remove and Change…, and Send a test, whose result is one note
  per iPhone under the row, `danger` when it was not sent. The secret is a
  password field in the dialog only, and is never shown again. Who a relay
  can reach is said in that dialog and on the steps page, not on the tab.
- **Key fields (a bot's key request, a connection's keys):** a password field
  that also takes a key of several lines. Such a key is held as pasted and
  stays hidden: the field shows dots and is not edited in place, one line
  under it says "Key of N lines" with an underlined Clear, and a paste replaces it.
  A stored key file that lost its line breaks says so on its row, in
  `--text-sub`, in place of "Stored" in its connection. Every key's row has
  Enter again (secondary), which opens the same dialog, or the connection at
  that key's field.
- **Controls:** a 30×18 switch (12px knob) with a 36×24 hit area, a select
  at least 140px wide with a 6px radius; buttons keep their shared sizes
  (26px `sm`, 32px `md`). These sizes apply only to the page's own rows,
  never inside a dialog, popover or listbox opened from it.

## Motion

- Minimal-functional. Spinners, the blinking cursor and bot avatars are the
  only perpetual motion; the welcome dialog and onboarding tour clips loop only
  while on screen and never under reduced motion. The one opt-in exception is
  the Attention blink setting's Continuous option (below): the user chose it.
- **Bot avatars** (owner decision 2026-10-16; Bots page, Avatars): a Mochi
  character breathes and blinks at rest and hops while its bot works; it is
  paused off screen, and `prefers-reduced-motion` turns it off.
- **Attention blink** (Settings → Appearance → Sidebar, per user). A sidebar
  row that waits on you (an open dialog, or a turn that ended on a question)
  pulses: Off
  (the hairline only), Once (three soft beats over ~1.5s when the wait starts),
  Once + remind (the default: the same pulse, then again every 30s / 1 min
  (default) / 5 min while it still waits) or Continuous (a slow ~2s pulse
  until answered). A finished turn has its own choice: Dot only (default) or
  Pulse once. The pulse is an opacity-only overlay between the row's fill and
  its content (`--attention` for needs you, `--selection-subtle` for a
  finished turn), so nothing moves; it is a CSS animation class picked from
  state, never a per-row timer. A row whose workspace is active or on screen
  never pulses, the row's own status mark does not breathe while the row can
  pulse (Off means still), and `prefers-reduced-motion` forces Off.
- **Status marks** (the running and waiting sidebar dots, the unread ring,
  the done-pane blink, a background tab's done dot) step between bright and
  dim on one shared clock (a flip every 600ms; the slow pulses take 2.4s),
  never an infinite CSS animation, which redraws every frame. They hold steady
  and bright while the window is hidden or unfocused and under reduced motion.
- **Finished pane** (Settings → Notifications, per user). A pane whose agent
  finished blinks until it is visited: its border (the default), the whole pane
  three times and then the border, or the whole pane until it is visited. The
  whole pane is a `--accent-green` fill at 18% over it, tab strip included, on
  the same clock; the border stands still meanwhile. The one fill of its kind,
  because the user chose it: it shows only while the clock runs, never at rest.
  Three times means three seen: the clock's beats count while the pane is on
  the screen, once per finished turn.
- Tokens: feedback 120ms (`--motion-feedback`), ease-out
  `cubic-bezier(0.22, 1, 0.36, 1)`; transitions only for state changes
  (hover, expand, open). Theme swaps are not animated. Reduced motion
  disables them.

## References

- Token source: `src/renderer/themes.ts`; generated CSS:
  `src/renderer/styles/globals.css`; component rules: `src/renderer/styles/ui.css`.
- Earlier approved artefact: `designs/redesign-20260711-bridge/` (the Amber
  theme's layout).

## Decisions Log

| Date | Decision | Rationale |
|------|----------|-----------|
| 2026-07-11 | Terminal-first + premium chrome (not chat-first, not dashboard) | Raw-terminal ground truth is the moat; chrome was the gap |
| 2026-07-11 | Custom titlebar 36px, `autoHideMenuBar`, `titleBarOverlay`, no titlebar search | File/Edit strip killed the app feel; center = drag region (a titlebar without one eats every click) |
| 2026-07-11 | Unified mission control (Fleet + Orchestrator + Channels in right pillar; sidebar = workspaces only) | Agents/orchestrator/channels felt disconnected split across edges (owner feedback) |
| 2026-07-11 | Amber kept as focus hue; swappable via single `accent` token | Owner unsure on yellow — de-risked by token architecture + amber diet |
| 2026-07-11 | Amber diet codified (5±2 points, no washes, hover-expansion, diff=green, 2-rendition attention) | v1 mockup overused amber → read as "yellow app", not "one lit instrument" |
| 2026-07-11 | Status footer instrument strip (model·approval·ctx·cwd·running·needs) | Always-visible agent state |
| 2026-07-15 | Two-accent split: amber (`--accent-cursor`) = alive/attention, steel-blue (`--accent-blue` #6E9BC4) = navigation/interactive; focus moves amber→steel | `--accent-blue` was overloaded (157 renderer usages, all reading amber since accentSecondary==accent); one hue can't say "alive" AND "clickable". Cockpit warm/cool tension; `accentSecondary` token already existed for it |
| 2026-07-15 | gpui-style component surfacing: buttons/inputs/menus/cards get surface-lift + top inset-highlight (①), inputs recessed + accent focus ring (②); button radius 4→5px | Flat-to-the-point-of-unfinished read as cheap; adds crafted depth within the existing "elevation 3 levels" rule (not gradients/glows). Amber diet unchanged/improved |
| 2026-07-15 | Action = warm: primary/CTA buttons moved to `--accent` (solid warm fill, the one filled button per surface); new `--accent`/`--accent-rgb` semantic vars in every theme; alive≠warning hues for stars/taegeuk; 4 mono-accent themes gained the warm/cool split | Design review scored "primary=steel" as the brand-weakening flaw: the most important button read cold and amber demoted to a dot. Actions DO (warm), navigation GOES (cool) |
| 2026-07-19 | fan-out moved toolbar → deck control bar (revises the "AI-directed actions (fan-out, broadcast)" toolbar contract at Component Rules); Broadcast stays in the toolbar with an inline recessed popover (was a dead `window.prompt`) | fan-out is a fleet-spawn command → belongs next to Mode/Loop/Schedules, not the per-terminal toolbar; a deck-header/Fleet home dies on an empty fleet, the control bar renders on `activeWorkspaceId`. Broadcast's per-terminal scope matches the toolbar framing |
| 2026-07-19 | Menu IA = hybrid — Git·Review stay as deck tabs (not moved to center) + a warm Review badge (dirty-workspace count, reusing `metadata.gitSync` — no new polling); hunk diff stays center (DiffPanel); the orchestrator-model chip moves from the deck-tab header to the control bar | The "diff needs hero width" premise was false (diff already opens center via `addWorkspaceDiffSurface`); Git/Review are vertical rosters that belong on the deck. Always-on glance (dirty badge) beats hiding it behind a tab. Model chip frees the tab strip so 4 tabs + collapse fit the 248–320px deck |
| 2026-07-20 | 메뉴 IA=시안 A — Git·Review를 덱에서 중앙 페인 surface 탭으로 이관, 덱은 Orchestrator·Channels 2탭 (2026-07-19 hybrid 결정을 대체; Review dirty 뱃지도 롤백) | 오너가 시안 A를 명시 선택 — Git·Review 진입점을 각 페인의 SurfaceTabs 액션 클러스터로 옮겨 작업 맥락(활성 터미널 cwd) 옆에서 열고, 덱은 오케스트레이터/채널에 집중 |
| 2026-07-20 | fan-out은 에이전트 툴바로 복귀(2026-07-19 "toolbar→control bar" 결정 되돌림), 오케스트레이터 모델 선택은 컨트롤 바 칩에서 Agent 탭 인라인 드롭다운으로 이동 | fan-out 버튼을 툴바 우측(New chat 왼쪽)에 되돌려 함대 스폰 진입을 터미널 크롬에서 바로; 모델 선택은 탭 라벨 `Agent (모델)`을 활성 상태에서 재클릭해 여는 인라인 메뉴로 통합해 컨트롤 바를 Mode·Loop·Schedules로 정리 |
| 2026-07-20 | Git·Review=워크스페이스 헤더 탭(중앙 상단 행 우측)+중앙 전체 표면, 페인 탭=터미널·브라우저(·diff·editor) 전용 (같은 날 시안 A 페인-탭 결정을 대체) | Git·Review는 워크스페이스 단위 데이터인데 페인 surface 탭에 붙여 어색한 동작이 연쇄됐다(세트가 첫 터미널에 붙음, 분할 시 한쪽만, 다른 페인에서 점프, 좁은 탭 잘림). 헤더 탭으로 승격해 워크스페이스 스코프와 맞추고, 클릭 시 페인 그리드를 덮는 중앙 표면(GitTab/ReviewTab, max-w-720)으로 연다. 페인 그리드는 display로만 숨겨 터미널 PTY를 살린다. GitTab은 cwd prop 없이 활성 페인 cwd를 라이브로 따라간다 |
| 2026-08-14 | Deck header = icon strip (Agent · Git · Channels · web, 36px glyphs); collapsed deck = a 36px vertical glyph rail on the deck's edge; the Agent · Git · Channels · web rows at the sidebar's foot are gone | Three text tabs ate the entire header of a 248–320px column. The entry points sat on the opposite edge (the sidebar's foot) and disappeared outright when the sidebar was collapsed (MiniSidebar never carried them) — what opens the deck lives on the deck's edge. The tab name and the current orchestrator model moved to the tooltip / accessible name |
| 2026-08-15 | Agent verbs leave the workspace-spanning 36px toolbar and go home: compose (⌘G) + attach + new-conversation on the focused pane tab cluster; Broadcast is a compose target (This pane / All N terminals, All N armed 4s); Multi Task / Start agents on the selected workspace card (deck header only when the sidebar is collapsed). No titlebar verbs, no hover bar, no bottom strip | Chrome must match blast radius. A pane verb owned by both panes in a split lied; a fleet spawn that unmounted at 0 agents could not start a fleet; the 36px strip stole a chrome module from the terminals |
| 2026-08-18 | Reverts 2026-08-15. The agent verbs are one workspace-spanning bar again (attach · files · snippets · rich input ⌘G · Broadcast · Multi Task · new conversation), but it OVERLAYS the workspace column and is revealed on approach rather than always on. The pane tab cluster keeps split · browser · zoom only; the sidebar card and deck header carry no fan-out trigger. A pin toggle restores the always-on strip per operator | Owner call: the split homes cost more than the ownership precision bought. Three entry points for one verb (empty card / roster header / deck header, each with its own label and visibility rule) meant no muscle memory, and a 420px form opened from a 240px column covered the hero. Overlaying answers the objection the removal was built on — the bar spends no chrome module, so the terminals lose nothing — while the reveal is guarded so it cannot fight the prompt line it sits over: a dwell delay, suppressed under a held pointer button (drag-select) and on keystrokes, and a keep-alive band the height of the bar so it does not retreat from the cursor reaching for it |
| 2026-08-18 | The collapsed deck's 36px vertical glyph rail is gone. Reopening moves to a single `«`/`»` toggle in the titlebar's right cluster, beside Settings, carrying one aggregate dot when the collapsed deck holds unread channels or dirty worktrees. Tab selection stays in the deck's own header | The rail spent a full-height column on four glyphs and a chevron with ~85% of it empty, and the terminals paid for it. One command deserves one button, and the deck's state is app-global (no workspace scope), so the app-wide titlebar row is where it belongs — the same row that already carries Settings and the fleet vitals. This satisfies the 2026-08-14 decision's REASON better than the rail did: the entry point had to stop vanishing with the sidebar, and the titlebar never collapses. The dot is a boolean, not a total — unread messages and dirty worktrees are different kinds of thing and summing them would invent a number that means nothing; at zero there is no dot, per the no-dead-gauges rule. Cost accepted: opening a SPECIFIC tab is now two steps (open, pick) where the rail did it in one; ⌘K carries per-tab commands |
| 2026-08-24 | Stashed panes are listed in the SIDEBAR roster, after the running agents (amends "Left sidebar = navigation only. Agents do NOT live here", 2026-08-14). The rows are pane-level, keyed by paneId, and a click brings the pane back into the layout and jumps to it. The pane-action cluster gains a fifth button (archive glyph) between browser and zoom, 116px → 142px | Owner amendment. A stashed pane's row IS a navigation affordance — click = jump, the same verb the agent rows already carry — so it does not reintroduce agent state on that edge; it reintroduces a destination. The alternative (Fleet-only) fails the case the feature exists for: the pane just vanished from the layout, and the list that explains where it went has to be the one already in the user's eye. The status dot stays FILLED and undimmed — dimming is the convention for dead, and this pane's entire claim is that it is alive; a hollow ring drawn with box-shadow vanishes under forced-colors, taking the row's only status signal with it. Stash is signalled by the archive glyph, the list position and the label instead. The action verb rides title/aria + :focus-visible, never a hover swap of the status text: swapping it would hide the proof of life at the moment the user looks for it, and leave keyboard users with no verb at all |
| 2026-08-24 | A pane below 222px collapses the five-button action cluster into one `⋮` (31px) that opens the same actions as a vertical menu; the ⋮ persists however narrow the pane gets (the tab strip scrolls, so identity survives it, and the menu holds the ways out — zoom, stash). Right-clicking a pane header opens the same menu at ANY width (rename inputs keep their native edit menu); only the Settings toggle removes pane actions. The threshold derives from the cluster constants, never restated | Owner call (⋮ menu chosen over shrinking the cluster or dropping it). The drop-outright fallback removed stash and zoom exactly when a crowded layout needs them most, and "browser tab in THIS pane" had no other entry point at all — the palette's Open Browser force-splits a new pane, worsening the crowding it was asked to relieve. The sub-222px band is reachable, not theoretical: a 1536px screen with the deck open leaves ~996px of grid, so five columns land at ~199px. The menu reuses placePopover and the ContextMenu body-portal pattern (#957) — one popover language, nothing new — and hands focus back on close so the keyboard path is round-trip |
| 2026-08-29 | Future prompt scheduling lives in the workspace-spanning agent toolbar as a quiet clock action, not in Command Deck schedules. Creation and delivery require a daemon-owned, canonically identified agent; local fallback fails closed. The popover includes other-session rows, and explicit pane close prunes its schedules | The target and execution contract are per-session: one immutable PTY plus one verified agent family. The daemon alone owns canonical process identity and serialized stdin, so it can accept idle readiness while guarding recent/concurrent human input and make each occurrence at-most-once. Command Deck schedules start new workspace-orchestrator turns and carry different autonomy semantics; sharing their surface would make blast radius ambiguous, while a focused-only list would strand unavailable schedules |
| 2026-08-30 | Scheduled prompts bind to a daemon-minted session incarnation in addition to PTY id and agent family. A replacement session permanently pauses the row with a danger dot and “session changed — recreate”; only Delete remains, because Resume cannot make a stale target valid | Short PTY ids are convenient addresses, not permanent identities. Recovery and supervised replay preserve the logical incarnation, while a genuinely new session receives a full UUID. Making replacement terminal and visible closes accidental id-reuse retargeting without adding modal confirmation or noisy chrome |
| 2026-09-05 | One status-dot vocabulary, derived from the task ledger status by a single shared helper: amber = working/running or review_requested (the brain owes a move) · gray = working but idle · red = needs input · green = completed/clean only · muted = failed/cancelled. Green never means "open" | The design audit found the same task green in the sidebar (open = green), gray in the deck panel (worker idle) and green again on the workspace card (git clean). Three surfaces, three meanings for one dot; the reader cannot tell "done" from "waiting" |
| 2026-09-05 | The sidebar's TASKS list is gone; it becomes a one-line summary (`TASKS · N open · M need you`, click = deck task panel) and renders nothing at zero. Per-task rows, their status dots and the task-channel jump live in the deck task panel only (capped at 5 rows + `N more`, expansion remembered) | Restores "left sidebar = navigation only" (2026-07-11): the list repeated the deck panel and the task workspace cards, so twelve tasks were drawn three times and the sidebar stopped being a map. The 2026-08-24 stash-row amendment stands (a stashed pane is a destination); a task row was a status readout, which is the deck's job |
| 2026-09-05 | Attention grammar applied to approvals: the dialog and the Fleet inbox are the two renditions; the deck header countdown renders only while the Fleet inbox is not on screen. Titlebar vitals follow the no-dead-gauges rule: the memory chip appears above a threshold, the clock is off by default | One pending approval was drawn three times (dialog, deck header badge, Fleet row); `553MB 09:22` sat in the titlebar as a permanent gauge |
| 2026-09-05 | Inter is bundled after all (400/500/600, OFL), reversing the earlier "not bundled → system-ui" shortcut in globals.css; inline code in the brain transcript is mono on `--text-sub`, never accent; the Mode chip is text + dot at rest, no tinted fill | The audit measured the UI in `system-ui` (the "gave up on typography" signal) and counted amber spent on code spans and a permanent red-tinted pill — the one-lit-instrument thesis fails when prose and a mode label glow |
| 2026-09-21 | Refine the outer shell first: global sidebar shortcuts, 13px navigation and pane labels, quieter neutral selections, and an inset terminal frame. Workspace menu descriptions use 11px text. Existing terminal content stays in place; assistant-ui chat is a later phase | Improves readability and navigation while preserving the terminal-first workspace and existing actions |
| 2026-09-21 | Replace the titlebar's ambiguous double-chevron with a 28px-high tools-panel icon + 13px label, explicit open state, and a mirrored panel-side icon. Settings lives in the full/compact sidebar, including its onboarding target. Preserve Minimal/Standard visibility recipes and saved individual preferences | Makes the top-right control explain its target and removes duplicate settings. Minimal remains a supported contributor-requested workflow, with settings always reachable to restore Standard |
| 2026-09-23 | Fleet becomes a three-section attention board (Needs you / Running / collapsed Idle) with a one-line detail, elapsed time, a changed-since-last-look dot and row verbs; section and detail come from one pure selector | Twelve identical idle cards with no last activity answered nothing. Fleet is triage — what needs me, what is moving, what has gone quiet and for how long — and the sidebar stays the map |
| 2026-09-24 | Dialogs and forms get shared primitives (Dialog, Field, Switch, Checkbox, Select, SegmentedControl, Badge; Button sizes and a destructive alias) and a "Dialogs & forms" rule set; the welcome dialog and the onboarding tour are the first adopters, with short preview clips. The settings gear becomes a cog | The outer chrome had the Bridge design but every modal still used the old UI: monospace prose, green borders, several amber buttons per dialog and a steel-filled Next. Shared primitives make the grammar the default, and a clip shows what a feature does where text alone did not |
| 2026-09-24 | Owner: quiet surfaces for dialogs and forms. Surface radii 8/12/14 (chrome keeps 5/6/7), flat secondary buttons, neutral switches and checkboxes, sentence-case muted labels, grouped rows in one container, the notice row, the popover section model, 16px dialog titles, one soft shadow and no bevels | The first pass carried the chrome's machined look into dialogs, and they read heavy and busy. The owner chose a quieter, almost colourless surface where the single warm primary is the only colour, lists read as one calm group, and a status that needs an action carries it on the same row |
| 2026-09-24 | Settings reorganised into one-question tabs (Claude Code, Accounts, Orchestrator, Roles & fan-out, Remote & phone split out of the old Accounts/Agents tabs; the agent toolbar moves to Appearance, first-run setup to General) and rebuilt on the quiet-surface primitives: one container per section, Field rows, Learn more for long copy, a language Select without flags, an Inter header and no footer | The Accounts and Agents tabs each held four or five unrelated things and the categories did not sort; every tab mixed card-per-row boxes, mono headings, uppercase labels and bright input borders. One question per tab makes a setting findable by where it belongs, and one row grammar makes every tab read the same |
| 2026-09-24 | Sidebar redesign (#1481): the roster lives in the sidebar with a drawn identity monogram per agent kind; status is told by shape (dot / ring / ✕ / check / hollow ring / none) and an idle active workspace is no longer green; collapsed rows summarise agents by glyph and status; fan-out tasks nest under their owner with a rollup, provenance tooltip, a link back to the owner and a close-finished action; a Recent activity order; the sidebar is 264px and resizable 220–400px | With several agents per workspace and fan-outs creating a workspace per task, the flat list could not say which agent was which, whether "green" meant done or merely selected, or which workspace a task came from and who asked for it. Shape survives colour-blindness and forced-colors; nesting keeps a fan-out's tasks next to the work that spawned them; the width was the first thing the new row content needed |
| 2026-09-25 | Sidebar agent monograms removed (owner: the one-letter frame read as cheap and repeated the same C on every row): Claude is unmarked, other agents are named in muted text, the collapsed summary counts per status group | Identity only matters as the exception; the default agent carrying a mark on every row was noise |
| 2026-09-25 | Fleet gains a Ready to review section (finished, still-open fan-out tasks: title, owner, branch, change summary, PR, time since finished; Open diff / PR / Jump / Close) between Needs you and Running, and the owner's rollup adds `K to review`, both from one selector | After a fan-out every finished task had to be opened one by one to see what it produced. A section, not a tab, keeps Fleet one list; the sidebar link and the section read the same predicate, and nothing is drawn at zero |
| 2026-09-25 | The sidebar becomes a glance board: Attention is the default order (needs you → finished → running → unconfirmed → idle, newest first, pins keep their slot, new workspaces hold the top, re-sorts wait for a 3 s settle or the pointer leaving); rows carry a --text-main "changed since you last looked" dot; the sidebar and Fleet read one attention classification | Owner call: with the roster in every row, the sidebar already was where the eye goes, and making it navigation only sent the user to Fleet for the one question the list could answer itself. Fleet keeps what a list of rows cannot hold — search, filters, bulk verbs, previews. Rows that jump while the pointer is on them destroy aim, so the order is applied only when nobody is reaching for a row |
| 2026-09-26 | Pin means pinned to top (supersedes "a pin keeps its slot in the Attention order", 2026-09-25): offered in every sort order, the pinned group leads the list and the rail in its own order and never re-sorts; only the rows below it sort and settle. The group is the head of the stored order, so Ctrl+N, rail numbers and the phone's `order` follow it. Drag reorders inside the group in every order; in Manual a drop beside a pinned row pins, beside an unpinned row unpins. Saved pins load as pinned-to-top | Owner call: a pin that only held a slot did nothing in Manual and still let the row sit mid-list, so it answered "keep this where I put it" but not "keep this where I can see it". Keeping the group in the stored order instead of beside it means every surface already defined on that order — shortcuts, rail, phone — agrees without a second ordering. The slot rule is dropped rather than kept alongside: with the group at the top, a slot in the middle of a sorted list has no remaining use |
| 2026-09-25 | Agent mention picker (⌘⇧2 / F2): the command-palette panel with a second footer row — a message field and one Send button that is the primary (warm) only while a message and a target are both there, otherwise secondary — and a one-line status slot under it that swaps the key hints for the send result (sent in `--text-main`, stored in `--text-sub`, refused in `--accent-red`). Rows are pane-level: status mark, agent name, muted tab title, workspace, mono coordinate; no agent logos. Sidebar roster rows get a hover/focus `@` that does the picker's Enter without the picker. Drag-and-drop stays | Addressing another agent by dragging a card pasted a whole markdown block and needed the mouse. A palette keeps one list and one grammar; the send result belongs next to the field that caused it, not in a toast that vanishes while the user reads it |
| 2026-09-27 | Owner decision: the sidebar's Fleet shortcut carries the Fleet board's live counts as small trailing 11px text — `needs you N · running M`, each part hidden at zero, nothing at all when both are zero. Only the needs-you count is warm (`--accent`, one meaning-point); running is `--text-muted`; no chip or fill. The compact rail has no room for numbers, so it reuses its existing 5px warm dot, shown only while something needs you. The label always keeps its width: on a narrow sidebar running drops out first and needs you shrinks to its bare number (at the 220px minimum only the number shows). The accessible name (and the rail tooltip) is built from the same visible strings, so it contains what is shown: `Fleet, needs you 2, running 3`. The numbers are the lengths of the board's own Needs you and Running sections (`selectFleetBoard`), so finished and unconfirmed rows count as needs you, exactly as on the board | The shortcut is the Fleet destination's own rollup, not a third rendition of any one event: a row's red wash stays the evidence, the footer chip stays its own (narrower) count, and this says where to go. Counting the board's sections instead of re-deriving status means the shortcut and the board can never disagree. Running stays neutral so a busy fleet does not spend the amber budget on work that needs nothing |
| 2026-09-27 | Owner decision: fan-out tasks nest under the pane that requested them, not in one block under the workspace — `Workspace › roster pane row (fold chevron + ⑂ count) › tasks`, plus one trailing `From closed pane` group for tasks whose requesting pane is gone or unknown (GUI, orchestrator, legacy stamps); the workspace-level `From closed workspace` group stays. Fold state, rollup and Close finished move to the pane; the task row's `by …` line and the roster's `N requested` count are removed; Fleet keeps its requester text. No new amber: the count is muted, needs-you is red only while folded | With two agent panes fanning out, one block under the workspace plus a `by …` line on every task made the eye join rows to panes by reading. The tree says it by position, costs no extra line per task, and Fleet — which has no tree — is the one place the text is still needed |
| 2026-10-05 | Sidebar critique fixes: rows become a keyboard tree (one Tab stop, arrows, → / ←, row actions only after the row has focus); errors get their own Attention tier between needs you and finished, with an `Error` word; a needs-you row shows its question instead of the branch; the needs fill drops below the selection and a selected needs-you row adds an accent ring; status words and the roster chip move onto the name line; the rail draws the shared marks; a header order button | A sidebar row was reachable only by pointer, a selected needs-you row looked unselected, the row said who was waiting but not on what, and an old error sorted among finished rows. Fleet keeps counting errors under Needs you (#1807), so the sidebar's tier changes order and wording only, not the shared counts |
| 2026-10-06 | Owner decision: needs you is a clear, saturated attention orange instead of the amber/yellow, in every place it appears (sidebar dash, ring, label and counts; rail mark, badge and dot; Fleet chip, section dot and row word; titlebar count). One orange hue family with a value per look (`ATTENTION_COLORS`: fill, text, badge ink); light looks pair a vivid fill with a darker same-hue text. The caution yellow stays for warnings | The amber read as a muddy brown/gold on the light looks, and the deepening color-mix behind the light-look badge made it worse. A per-look orange stays vivid on every look and keeps text and badge digits at 4.5:1 without mixing |
| 2026-09-27 | Owner decision: attached remote workspaces join the one workspace list instead of a bordered section under it. In Attention they sort with the local rows by their most urgent agent pane on the same scale (a stale mirror counts as idle, its status is frozen); in Manual and Recent they follow the local rows in attach order. Never pinned, dragged or given a Ctrl+N hint. The host line leads with a muted server glyph (no new amber), a mirror whose agent needs you carries the local row's needs-you wash, red dot and label, a stale row is dimmed, and the header count and workspace search include remote rows | One glance board: a remote agent that needs you was invisible below every local row. The glyph says "another machine" without a host header, and dimming is already the convention for not live |
| 2026-10-01 | Owner decision: Settings gains a **Computer use** tab, last in the Agents group after Browser. It holds the opt-in switch (off by default; its description states that screenshots and window text go to the agent's model provider), the native helper's status as a Badge (success when ready, neutral otherwise — never amber), the global stop key as `ui-code`, and two read-only rows saying what is asked per app and what is never allowed. No primary button on the tab | Letting agents drive other apps is its own question — it is not about the agent browser, and folding it into Browser would bury a new security boundary under unrelated rows. The state lives in its own `~/.wmux/computer-use.json` (main-owned, not the daemon's `config.json`) because the MCP server reads it too |
| 2026-10-03 | **Proposed (owner-directed, pending final approval):** neutral glass look — zero-saturation tokens with a content-mix fill ladder, one blue state accent (running/focus), amber = approval, emerald = done, solid white primary, borderless 26px chips, 6/8/12/16px radii, card rows with two muted metadata lines, 40px chrome module, platform UI font with a 10–14px scale, dark-only window glass, always-visible turn footer. Replaces the amber/steel grammar, the bevel surfacing, Inter, the four-step scale and the 36px module; wmux icons are kept. See "Proposal — Neutral glass look" | Owner call after reviewing a first, more conservative draft: adopt the reference look nearly as-is rather than blending it with the existing grammar. Colour carries state only, so the screen reads calm and every coloured mark means something; translucency and fills instead of outlines give the modern finish |
| 2026-10-03 | **Shipped: the new look.** Five built-in themes (Tint default, Zinc, Graphite, Paper, Amber Line) with per-theme style knobs; a window frame holding one floating rounded sheet; a 48px icon rail of pages (Workspaces, Fleet, Schedules, Remote); a titlebar with a centred search pill and Settings and tools-panel icons at the right; Fleet as a four-column board, Schedules as a list and one-box composer, Remote as a two-column dashboard; a workspace filter in the sidebar (with a Waiting (usage limit) status); the one-boundary rule; a 13px chrome face with 500 emphasis. Supersedes the proposal row above, the amber/steel grammar, the 5±2 amber budget, the machined bevel, the 36px module and the Fleet overlay | Owner approval of the local build after review in every theme. Pages replace overlays so nothing covers a half-visible terminal; one boundary per element and fills instead of outlines keep dense screens calm; colour carries state only, so every coloured mark still means something |
| 2026-10-03 | Owner decision: Git moves from the tools panel to a collapsible section at the foot of the sidebar; the Git tab's worktrees and the Review list's workspaces become one row per worktree. The deck keeps Orchestrator (and the opt-in Channels). The titlebar toggle's dot no longer counts dirty worktrees. | Git is about the active workspace's repo, so it belongs beside the workspace list; the deck stays the agent's surface. Capping the section at 45% keeps the list usable, and a folded section reads nothing. The dot would have pointed into a panel that no longer shows worktrees. |
| 2026-10-03 | Owner decision (supersedes the same-day sidebar row above): Git is a rail page below Remote, not a sidebar section — the current-branch card, a This repo / All repos scope, then Pull requests and Worktrees. The titlebar branch text opens it; the rail icon carries a red dot for failing checks or a conflicting PR; signing in to GitHub goes through `gh auth login --web`. | A page has the room the sidebar did not, keeps the workspace list whole, and puts every repo in one place. gh owns the credential, so wmux never handles a token. |
| 2026-10-04 | Git page left column = **Pull requests \| Issues** text tabs under one disclosure (choice kept per viewer); issues filter by all / assigned / created / label, open inline, and draw labels as neutral chips | Issues belong next to PRs on the same repo, not on another page; one mounted list keeps the polling cost of #1742. GitHub label colours would be colour without state, so the chips stay neutral |
| 2026-10-04 | Git page v2 (supersedes the row above): a one-line branch bar with one ship button (Commit → Push → Create PR → Open PR), Pull requests · Issues · Worktrees as tabs, PRs and issues as a list/detail split with a sticky detail header, worktrees grouped (in use / no workspace / cleanup candidates), view state in the UI store | The inline accordion buried long bodies and tables in a half-width column; a fixed split gives the detail the room. Worktrees were most of the screen on a busy repo but rarely the task. One primary that names the next step replaces reading four indicators to decide what to do. Cleanup candidates are worded as a check, not a verdict, because a quiet branch can still hold unpushed work |
| 2026-10-04 | Owner decision (Moa, PR E): the right tool panel is always Moa's chat (pinned to the HQ, whatever workspace is active), and Moa's character is the one exception to two chrome rules. **Motion:** the mascot keeps its approved idle squish and blink (and the working / needs-you / done loops) — the only perpetual motion besides spinners and the cursor — and stops under `prefers-reduced-motion` or Moa's own Reduce motion setting. **Size:** the titlebar Moa icon is the mascot at 20px (chrome icons otherwise cap at 16px); at 28px and under only the body and face are drawn. The "needs you" bubble pops under that icon for ~6s (decisions and finished delegations only, one at a time, polite live region, never takes focus), then shrinks to a dot: yellow = a decision waits, grey = an unseen plain reply. While Moa is on, the Moa icon is the panel toggle (DeckToggle hides) | Owner-approved art (Mascot6, Closed) and spec; a character the owner chose to give the main bot a face, kept calm by the reduced-motion switches and the one-bubble rule |
| 2026-10-04 | Git page reads first: Issues is the first tab, the branch bar folds to one thin line by default, issues and PRs drag onto an agent pane or a workspace row to hand them off (a confirm popover with an optional note), and signing in to GitHub is a full-page card with gh's device code shown in-app | Most visits are to read and route work, not to ship; the bar's controls stay one click away. Dropping on the agent you mean is quicker than copying a link, and the popover keeps a stray drop from sending anything. The agent gets a fixed reference to read with gh, never the item's text pasted in. The device code in-app removes the terminal round trip, which is the step most people stall on |
| 2026-10-04 | PR review lives in the Git page's detail pane: checks with failed-run logs and an explicit Rerun failed jobs, review actions, squash merge with an editable subject and an empty body, changed files with line comments and threads, and who acts next from the PR's work link | Reading and routing PRs already happens on this page; leaving for the browser to approve, merge or read a CI failure broke the flow. Every write is pinned to the head commit shown, so a push that lands while you read can never be approved or merged unseen. Logs are untrusted text, shown plain. Rerun is never automatic: a flaky job is a decision, not a retry loop |
| 2026-10-04 | The Git page leads with the repo: `owner/repo` with its open issue and PR counts, then Issues and Pull requests; branches and worktrees (the branch bar, the ship button) move into a secondary Worktrees tab. The Git page sits beside the tools dock instead of covering it, and an issue or PR dropped on the dock goes to Moa | The owner reads the repo's issues and PRs on this page and rarely its branches, so the branch chrome above the lists was noise. Covering the dock hid Moa exactly when work was being routed to it, and the jump from panes-plus-dock to one full-width page read as the window's proportions changing. Measuring the dock instead of reflowing keeps every terminal at its size |
| 2026-10-04 | The repo name in the Git page header is a repo switcher (All repos, each open workspace's repo, Follow active workspace); it replaces the This repo / All repos control. A pick sticks across workspace switches and restarts | The owner asked how to move between repos on the page. A page that jumped whenever the active workspace changed made reading another repo's issues impossible, and one control in the place the eye already reads the repo name beats a second, separate scope control |
| 2026-10-04 | On a rail page the titlebar names the page (Git, Fleet, Schedules, Remote) and hides `+` and the workspace's name and branch; Search & commands stays | Owner feedback: the workspace's title and New workspace read as part of the Git page while they act on the Workspaces page under it. Search & commands is global, so it stays |
| 2026-10-05 | Owner feedback, one PR: the right panel and its toggle exist only while Moa is on; the titlebar never shows New workspace and shows the workspace's name and branch only while the sidebar is collapsed, and drops the search pill (⌘K and the More menu open the palette); the rail drops the Moa `M` entry; the order is `wmux` then a sidebar toggle mirroring the tools-panel toggle, both bare icons with no rest or on fill; Settings leaves the titlebar for a `⋯` More menu at the rail's foot (Settings, Keyboard shortcuts, Check for updates, version), replacing the collapse chevron; the sidebar eases open and closed in 190ms with one PTY refit per pane; every rail page but Settings sits beside the tools dock; Moa's HQ is off the Fleet board, its counts, the titlebar vitals and fleet_triage, and Fleet rows gain Role…; Moa's panel drops its roster and control rows for one header `⋯` menu and scrolls as one column | The open sidebar already shows New workspace and the active workspace, so the titlebar repeated them. The rail's `M` read as a mystery letter and duplicated Moa's panel; the search pill duplicated ⌘K, which the More menu now lists. With Moa off the panel held only an off card and a ledger Fleet already shows. The brand anchors the corner, and a toggle that matches the other end's reads as a pair. Rarely used controls and duplicated sections crowded Moa's panel, clipped its decision cards and repeated the briefing. Moa vanished on Fleet, Schedules and Remote and its button navigated away; Moa is the main bot, not a worker. Refitting per animation frame would thrash every terminal. Removing the roster took away the only GUI for a pane's role, so Fleet rows carry it now |
| 2026-10-05 | A fan-out task's mission channel reads in Fleet, as the selected task's Conversation at the foot beside the preview; Moa's task cards, Waiting on you and the deck ledger link to it. No channel list returns | The Channels tab left with the Moa-only right panel (#1771), and with it the only desktop view of worker reports, instructions and ledger transitions. The foot is already Fleet's selection detail, so the conversation follows the selection without reflowing the columns |
| 2026-10-05 | Chat tool calls fold: consecutive routine calls collapse into one line (`Read 4 files`, `Edited 2 files +5 −1`, `Ran 3 commands`, else `Ran N tool calls`); approvals, questions, failures, notices and replies never fold. Tool rows are quiet: the title is `--text-sub` at rest and `--text-main` on hover or open, the verb is 600 and the object 400, and an inline disclosure chevron points right and turns down (0→90°), like every other disclosure. Diff lines carry a 2px inset bar in `--accent-green`/`--accent-red` at 50% over an 8% fill of the same hue — the only coloured fill, because it is the diff's own state, not a wash. Rows appended after a chat first loads fade in over 150ms (`--motion-ease-out`), never on first load or an earlier page, and not under reduced motion | A long turn buried its reply under one row per call. Folding keeps the reply in view while anything that needs a person stays out of the fold; the 150ms fade is a one-shot state change (a row arriving), not perpetual motion, and the diff fill is how a diff says added and removed |
| 2026-10-05 | Fleet returns to the attention list (one row per agent; Needs you, Ready to review, Running, folded Idle) in today's look, replacing the four-column board. Rows gain a now-doing sentence that outlives the turn (`Last: Edited foo.ts`), terminal output and the task Conversation move to a detail area under the list (selection, Space, Esc), and Moa's delegated work shows as tickets behind a Tickets chip that interrupt only for a pending decision and once with the final report | Columns split one glance into four reads, pushed finished panes away from the sidebar's own Needs you rule, and every card spent lines on chips; the raw glyph line (`✎ foo.ts`) read as code and vanished at turn end, so a finished row said nothing about what it did. A list answers "what needs me, in order" in one scan, the detail area keeps output and conversations one key away without putting terminal text in rows, and delegated work had no place to be followed once Moa handed it off |
| 2026-10-05 | Fleet's Needs you holds decisions only (questions first, then errors, stopped supervision, unconfirmed); finished turns leave it for a folded `Finished N · newest age` row, in Fleet, the rail badge and `fleet_triage` (which gains a `finished` list) alike — this supersedes the 2026-09-27 note that finished rows count as needs you. Moa's final reports sit in their own marked block. The chip, head and badge read one set of arrays; a live region says the count. A Needs you row's detail leads with the question in full and the prompt's choices (or Open approval / Reply / Jump), an error row names its last error line and Check opens the detail on it. One word (Finished), present tense while running, `--text-subtle` for small hint text, a focus ring distinct from selection, the row's side buttons out of the listbox tree (Shift+F10 opens the menu), and the rail badge in needs-you yellow | A design critique found 12 rows in Needs you of which 4 were decisions, three counts that disagreed (11/12/13), a question cut off at narrow widths with `No terminal output available.` beneath it, error rows that only said `Check the terminal`, five words for one finished state, 2.5–3.4:1 hint text, and an indigo badge for an amber state. A finished turn is something to glance at, not something blocking, so it folds like Idle; one set of arrays makes the counts unable to drift |
| 2026-10-05 | Sidebar row hover actions return to the row's flow: they end the git line in place of the diff counts and PR badge, end the name line on a branchless top-level row, or take a line of their own on a branchless nested task; focus reveals them like hover (amends "row actions floating over a faded right edge", 2026-10-03). No fade on the text column; a nested task row's hover never reveals its owner's actions; the workspace list clips horizontal overflow and the sidebar column clips (not scrolls) while it animates | The overlay covered the roster chip, the fade took the branch and diff with the name, and as a descendant rule it faded every nested task row while the owner card was hovered, so a hovered sidebar read as "fleet: ba", "wtas…". A hidden-overflow column is still a scroll container: a focus inside the half-open sidebar scrolled it 148px sideways |
| 2026-10-07 | Owner: blink rows that wait on you; per-user setting; default once + remind every 1 min; finished turns drop the needs-you border for a done dot; reduced motion forces off. Needs you = a question or an approval waits: an open dialog, or a turn that ended on a question (`pendingQuestion`); finished (done dot) = a turn that ended with no question. A plain turn-end `waiting` is never needs you, in the sidebar, the rail, Fleet, the titlebar, the deck briefing and the Tasks dot alike. The Continuous option is the documented exception to "perpetual motion only spinners/cursor" | "Done" and "you must act" looked the same, and a question the agent asks in its closing message is the most common thing waiting on the owner, so it stays flagged. A pulse catches the eye for the rows that wait; the setting lets each user choose how loud, and Continuous is allowed because the user opts in |
| 2026-10-07 | Owner: the needs-you row border goes from dashed to a 1px solid hairline, as quiet as contrast allows: `--attention-hairline` = the look's `--attention` mixed toward transparent at the lowest percentage that keeps 3:1 against `--selection-subtle`, `--selection-hover` and the column behind, measured per look (54–98%; light looks need nearly the full colour). Box shape, radius, the reserved transparent border, the fill and the selected row's accent ring are unchanged; Moa's Waiting on you rows follow | The dash read as busy chrome. One shared percentage could not pass on both dark and light looks, so each look carries its own, pinned by a contrast test |
| 2026-10-07 | Owner: the sidebar's default order is Manual (supersedes the 2026-09-25 Attention default); in Attention a new workspace lands last instead of holding the top; the Ctrl+N number is always shown, left of the name, in `--text-muted`, in every order | Rows that move on their own when an agent starts working cost the user the order they built. Ctrl+N already follows the stored order in every mode, so showing its number everywhere tells the truth about the key even when a sorted list makes the numbers read out of sequence. The number is a key label, not a state, so it stays neutral |
| 2026-10-08 | Owner: Fleet can show its rows as a four-column board again (Running / Needs you / Finished / Idle), as an opt-in layout beside the default list; filters, search, tickets and the detail area are shared, and the old board's folding, dense mode, idle peek and 1–4 keys do not return | Some operators read a fleet by column at a glance; one setting gives them that without bringing back a second set of data, counts or verbs |
| 2026-10-07 | The Ctrl+N number past eight workspaces: 1–8 on the first eight stored rows, 9 on the last, none between (amends the same-day "always shown" row) | Ctrl+9 jumps to the last workspace, not the ninth, so a 9 on the ninth row named a row the key never opens |
| 2026-10-09 | Owner decision: on the Git page, All repos shows Issues and Pull requests as one flat list across repos (newest update first) with a neutral repo tag on each row, and a row of repo chips (counts, multi-select, kept per viewer) as the filter; a row's tag toggles its chip. Today's grouped view stays behind a Flat \| By repo toggle. A repo with nothing open keeps a dimmed chip without a digit (an exception to No dead gauges, so a repo never vanishes from the filter); loading and failed reads show on the chip | Repos stacked in one column do not scale to many projects: the owner scrolled one long column hunting for repo headings. A repo becomes a filter, not the first level of the layout |
| 2026-10-09 | Owner decision: the flat All repos list is split into who-acts-next sections (Needs you · Ready to merge · Agents on it · Waiting on others) with a clickable count summary under the title, judged from wmux's own signals: PR state, the work link to a pane and that pane's live agent status, and the viewer's role per repo. Another author's PR, or an unrouted issue not assigned to the owner, is Needs you only where the viewer can write; a PR with no CI that is mergeable and needs no review is Ready to merge. Settled is deferred | Agents open PRs under the owner's GitHub account, so GitHub's author and review-request fields cannot say whose turn it is. Settled would always be empty because the lists read open items only. An upstream repo the owner does not maintain must not flood Needs you |
| 2026-10-10 | Owner decision (PC rail): the frame is one 48px rail plus a conditional 48px computer column left of it, hidden with 0 web-paired hosts. Amends the one-rail frame | A computer is a scope and a page is a destination; folding computers into the page rail collides with the collapsed sidebar's workspace list, and single-PC users must see no change |
| 2026-10-10 | Owner decision (PC rail, same day): no computer column. The frame is one rail again; the sidebar title is the PC switcher ("Workspaces · <PC> ▾", a dropdown with each computer's state, needs-you count and settings), one badge beside it sums the unselected computers' needs-you, and the collapsed sidebar gets one switcher item. Supersedes the row above | A 48px column took width from every window for a scope most sessions never change; the title already names what the list shows |
| 2026-10-10 | Owner direction (#1987 PR3): the Worktrees tab takes the who-acts-next grammar — In use · Uncommitted changes · No open PR · Cleanup candidates (a merged PR counts) · No workspace — with a summary line, plus snooze (1 hour / 1 day / 1 week / until it changes; any change of state ends it early) kept per viewer. Headers stay neutral; the PR knowledge is only what the page already read, so a repo whose list is not held shows no No open PR | Three groups said where a workspace sat but not what each worktree wanted. Uncommitted work nobody is on, unshipped branches and merged leftovers are the three things a worktree asks of the owner; snooze lets a known one stop asking without deleting it. Reading every repo's PR list for this tab would cost gh calls the page otherwise never makes |
| 2026-10-11 | Owner decision: bring back the file tree as an opt-in column opposite the sidebar, independent of Moa, between the panes and the dock, with its own bare titlebar toggle before Moa's. Amends "the dock opposite the sidebar is Moa's" and "Moa's icon, the right panel's only toggle" | #1440 dropped the toggle with the old right panel, which left the tree mounted but unreachable. A file tree answers "what is in this project" without leaving the terminals, a different job from Moa's conversation, so it gets its own column rather than a dock tab; placing it inside the dock edge keeps rail pages covering it with the panes |
| 2026-10-12 | Owner decision (5.0, agent factory): Moa's panel, its titlebar button, Settings › Moa and the Turn on Moa menu item are gone; the dock opposite the sidebar is always the room dock, with its Room toggle in the titlebar, and says so when the factory is off. The workspace an earlier version made Moa's HQ is an ordinary workspace again: listed, numbered and closable. Amends the rail's More menu, Tools panel, sidebar rows and Settings rows above | The factory's bots replace Moa's brain, so a dock that only existed while Moa ran would leave the dock slot empty for everyone. A hidden workspace nobody can close is a trap once nothing manages it |
| 2026-10-13 | Owner decision (approved layout change): the bots get their own rail page, **Bots** (봇; first named Company the same day), right below Workspaces — Workspaces · Bots · Fleet · Schedules · Remote · Git — laid out like a messenger: a conversation list (each workspace room a group, each bot a 1:1; HQ pinned first, the rest by latest activity) beside the selected conversation as a chat, with a needs-you number badge on the rail item that is the sum of the page's bot rows. Bot fan-out workers leave the Workspaces sidebar (task groups, header count, collapsed rail, Ctrl+N) for their bot's conversation; Fleet still lists them. Bots covers the whole sheet, room dock included (amends "every rail page leaves the dock in view"). Bot avatars are the owner's picture for the bot, else an initials tile on a token colour picked by the bot's id (owner, same day: mascot-style faces read as a copy of the reference app). One grammar exception, owner-approved: the owner's messages are right-aligned bubbles in the user bubble's neutral content-10% fill rather than the reference's accent fill (the accent is never an area fill) | A live dogfood showed bot workers landing in the owner's sidebar under the HQ workspace as "From closed pane" rows: they read as the owner's own work, duplicated what the room shows, and the hidden task workspaces inflated the Workspaces count. The owner reads and answers bots in a messenger every day, so the page takes that structure and interaction; DESIGN.md's tokens, type and one-boundary rule still apply. With the conversation as the page, the dock beside it would show the same room twice |
| 2026-10-13 | Owner decision: a pane is a terminal column plus a work area. Browser, editor and diff tabs leave the pane strip for a work strip on the same header line, split where the body is, with one expand toggle (#2140, #2151) | A pane that held a terminal and a browser split them, but an editor or diff tab covered both as a full-pane overlay, so one pane drew three different ways. One rule for every non-terminal tab keeps the terminal in view beside it; the shared line spends no header height and continues the body's one seam |
| 2026-10-14 | Images and PDFs from the file tree open in a read-only preview tab in the work area, which follows the file on disk (#2150) | The editor read every file as text, so an image showed as garbage and anything over 1 MB as nothing. Agents regenerate plots and reports while you watch, and the competing viewers we checked lose the reader's zoom and page, or show stale or torn files, on exactly that rewrite; so the update keeps the position and only ever swaps in a complete file |
| 2026-10-14 | HTML files from the file tree open rendered in the preview tab, offline by default (owner decision) | Agents produce coverage reports, charts and built docs as HTML, and reading them as source misses the point. A page from a cloned repo is untrusted code that can read the files beside it, so it runs in its own sandboxed partition with the network off until the person turns it on for that tab, and nothing it links to opens without a click |
| 2026-10-14 | Owner decision: the room dock goes — the dock opposite the sidebar, its titlebar Room toggle and the HQ room in it. The right side returns to what it held before the room dock replaced Moa's panel: nothing (Moa's panel existed only while Moa was on, 2026-10-05, and Moa is gone), with the file tree as the only opt-in column on that edge and its toggle the titlebar's last icon. Every rail page, Bots included, fills the whole sheet. Bot rooms and 1:1s are read and answered on the Bots page only. Amends the frame, Titlebar › Right, Rail and pages, the Tools panel (now File tree column) and the 2026-10-12/2026-10-13 rows | The dock showed the same rooms as the Bots page, so the owner met every conversation twice and the Bots page had to cover the dock to avoid a second copy. One place for bot conversations, and the panes keep the dock's 248–320px |
| 2026-10-14 | Owner decision: a bot worker's terminal opens in a worker panel beside its bot's chat on the Bots page — Open and Resume no longer jump to Workspaces or change the active workspace (its "N working" header line of the same day went to the working rail, below) | Bot workers are hidden from the Workspaces sidebar, so a jump landed on a workspace the owner could not find again; reading or answering a worker belongs next to the bot that started it. |
| 2026-10-14 | Owner decision (layout A of the mock, plus grouping): the Bots list is the Workspaces sidebar's column (264px, `--bg-mantle`, its row metrics) at one seam; the body is chat · 6px drag handle on the one seam · worker terminal or thread, 45/55 by default; the list header, the chat's pill row and the panel header are one 44px band with no rule under the chat's; the open bot is one group — its row and its worker tree in a single rounded `--selection` fill, nothing boxed inside, the shown worker in the title weight — while other bots' trees fold until toggled, the toggle inside the row's right edge. The right split is part of the Bots page body, an explicit exception to "nothing docks opposite the sidebar" | A list wider than the sidebar and headers at three heights read as three different apps; the Sidebar already says "this workspace and its tasks" with one fill, and the same grammar here says "this bot and its workers" |
| 2026-10-14 | Owner decision: bot workers are listed like Sidebar tasks inside the Bots list (under their bot: status mark, fan-out mark and title, branch and diff counts, a fold toggle with the count), and a click opens the terminal in the right-side panel; the panel never opens by itself. The working rail keeps the turn lines (and only the tasks the list cannot show); the worker panel's header is one line with a `⋯` menu and no pane chrome under it; a draggable seam shares the width (panel 55% by default); bubbles 4px apart in a run and 12px between runs, 78% wide, 14px/1.45 text; the 44rem column cap only applies without a side panel. Replaces the same day's Open buttons in the rail and the two-line panel header | The rail's Open buttons and the panel's tab strip and split icons spent the space the terminal needed; the Sidebar's task tree already answers "which workers, in what state" at a glance, next to the bot that started them |
| 2026-10-14 | Owner decision (Bots chat redesign; the reference messenger's bubbles and per-bot identity colours): messages are the reference messenger's bubbles in runs (this replaces the same day's flat-rows decision, made before the owner saw the reference's own window) — bots on the left in soft fills with the name above a run and the avatar once beside its last bubble, the owner on the right, runs of one author within ten minutes — with date and time separators, PR and issue links as chips, a centred room pill with its bots' avatars, a one-pill composer with "+", and per-bot identity colours — each bot's own colour (never a state colour) and shape on its avatar mark with a small face, its name above its runs and its `@name` mentions, the one exception to "colour carries state only" — merged system lines, a session "New" label and "N new" pill, a 44rem column, markdown for the owner's text and code blocks with one boundary, a language label, Copy and a 320px cap; a card that waits on the owner stays a distinct card inside its run (the needs-you hairline). Live work moves to a working rail above the composer ("<bot> working · 0:14", its queue, a neutral turn-only Stop, then worker and task rows with Open and Resume), replacing the worker bubbles at the end of the history and the header's "N working" line. A thread shows as its root with "N replies · last 14:02" and opens in a side panel with its own composer instead of narrowing the whole conversation. List rows gain a neutral unread count (this session); needs you still wins | The earlier bubbles spent lines on meta (a kind line, a footer time on every bubble) and split one reply into two colours; the reference messenger keeps bubbles but puts the name and the face once per run and the time between runs. Live work at the foot of the scroll pushed the latest reply away and said nothing about the bot's own turn. Narrowing the view to a thread hid everything else while answering it. The reference messenger's flat rows, rail and threads read faster, and DESIGN's tokens, colour grammar and one-boundary rule still apply |
| 2026-10-14 | Owner decision (Bots onboarding and registration): the empty Bots page is one centred "Name your first bot" panel whose Start turns the bots on, adds the bot to the current workspace and opens its 1:1 (Log in to Claude when the engine cannot sign in); `+` and Add work while the bots are off, after one inline confirm; the add form always shows its repository line with Change and None, a disabled Add says why, and a new bot's chat opens at once with "Starting <name>…"; one wording, Bots on / Bots are off / Turn bots on; no HQ pinning anywhere; a bot's worker is listed only on the Bots page (sidebar, active one included, Fleet, review queue, counts, `fleet_triage`, the phone). Supersedes the 2026-10-13 first-run card and pinned HQ room, and the note that Fleet lists bot workers | Registration was hard: Add hid while the bots were off, the repository attached silently, and a new bot vanished for seconds. A pre-made HQ and Moa bot appeared that the owner never made. Bot workers in the sidebar and Fleet read as the owner's own work and duplicated the Bots page |
| 2026-10-14 | Add PC over SSH has two entry points: a last "+ Add PC over SSH…" row in the PC switcher dropdown and a ghost "No invite? Add a PC over SSH…" link under Connect a PC's Paste tab. An SSH host that needs a person shows "SSH needs you" / "Identity changed" in its switcher row, which opens the host check (owner decision) | A server or VPS has no desktop to send an invite from; the entry belongs where computers are already chosen and where pairing starts, without a new page or rail item |
| 2026-10-14 | Owner decision: + creates a workspace on a granted remote PC. With a paired computer selected, the sidebar header and the collapsed rail show `+` only when that host advertises workspace-create-grant and this desktop holds the grant (added over SSH); it opens a shell there and the new workspace in its list. Hosts without the grant keep no `+`. Amends the collapsed sidebar's "no new-workspace button" | The smoke showed a server added over SSH could only get a first workspace through a local pane's right-click "— remote". The grant already lets this desktop create there, and a `+` that made a local workspace instead would misstate which computer the work runs on |
| 2026-10-15 | Orchestrator decision (team workflow track): in a room with an enabled coordinator, an owner message that names no bot goes to the coordinator alone, and the composer's muted line says "To <lead>"; Add team in the add form makes the five-bot team (lead first) in one action, a ghost button with no new chrome | The owner talks to the team's lead, who decides who works on each request; a room-wide wake of every bot would start five parallel answers to one request |
| 2026-10-15 | Owner decision (bot connections): MCP servers for bots' workers live in one library, Settings › Bots › Connections (one row each: name, purpose, who gets it, Key missing in the needs-you text, on/off, Edit, Remove asked in place), scoped to every bot by default or to the bots picked; a bot's profile lists the ones that apply to it with a per-bot off switch for every-bot ones. Amends the profile's item list only | Grok-Bot-style connectors without a per-bot settings page: defined once, the owner sees every connection in one place, and a bot's profile answers what its workers can reach |
| 2026-10-15 | Owner decision (dogfood of 4.5.0): in a room, an `@Name` of one of its bots anywhere in the message addresses that bot (with any chips picked), and typing `@` suggests the room's bots. Amends the Composer's "an `@name` inside a sentence is plain text" | The owner typed `@대장` in the workspace room and the message did not reach that bot: a mention that works only at the very start of the message reads as broken |
| 2026-10-15 | Owner decision (dogfood of 4.5.0, recommended option): a bot's 1:1 and its workspace room are separate conversations. The 1:1 is its own thread of the room (`dm:<botId>`): the owner's messages there, the bot's answers, its greeting and the work it starts there (a coordinator's request thread); the room never shows them, and a bot's room posts never show in its 1:1. The room is listed once the workspace has two or more bots; a lone bot has only its 1:1, which also keeps what it says in the room. Cards from before 1:1 threads keep the old 1:1 filter. Amends List and System lines | The 1:1 was a filter of the room, so the coordinator's greeting showed in both and every 1:1 message showed in the room: the owner read them as mirrors, and a room appeared for a single bot on its own |
| 2026-10-15 | Owner decision (modelled on the reference messenger the owner uses): group chats are the owner's. No workspace has a room by itself and no bot makes one; `+` › New group chat takes a name and two or more bots of one workspace (they share its repository and room), and a group's pill renames it, changes its bots or deletes it (its messages stay saved). A group lives in its own thread (`group:<id>`) with the work started from it. A group message goes to every bot in it unless bots are picked in the recipients control above the composer ("To: everyone ▾", a checkbox per bot; a typed `@Name` ticks its bot; the picks reset after each send); the coordinator-only routing of an untagged room message is gone. Nobody greets first in a group and no "joined" line is drawn: a bot new to the group introduces itself in its first answer. Add team makes the bots only, then offers Make a group chat with this team. A room the owner had written in became a group named after its workspace, reading on in General. Amends List, Avatars, Needs you, Chat, Composer, Add bot and First run, and the same day's 1:1-and-room row; supersedes the same day's coordinator-only routing and its "To <lead>" line | The owner asked how they would even know who the coordinator is: a hidden rule that sent untagged room messages to one bot read as the room ignoring the rest, and a room that appeared on its own for every team was not a conversation the owner had chosen |
| 2026-10-15 | Owner decision: the Bots rail item is listed only while the bots are on; they are turned on in Settings › Bots, whose switch description says so, and the item appears at once without leaving Settings. Turning them off while the Bots page is open returns to Workspaces; the Toggle Bots shortcut and the palette's Open Bots open Settings › Bots while they are off. The first-run panel is reached only with the bots on. Amends Rail and pages, Bots off, Add bot and First run | A Bots item on the rail from the first launch advertised a feature the owner had not chosen, and opened a page that could do nothing until the bots were on. Settings stays open after the switch because Settings › Bots has its own add form and the plan and connection settings the owner may be setting up |
| 2026-10-15 | Owner decision: settings type and spacing were too large and loud. Settings gets its own calmer scale: regular-weight 14px row labels over quiet 12px descriptions, a 22px/500 page title, 12px nav group labels and 13px section headings in `--text-sub`, the selected nav row in the look's own selection treatment instead of a fixed accent edge, hover on `--hover-fill`, a 30×18 switch with a 24px-tall hit area, a narrower 6px select and a 680px column. Scoped to the Settings page's own rows; the shared Field recipe, dialogs, popovers and listboxes are unchanged | Bold 13px labels over 11px descriptions made every row shout at the same volume, and a fixed accent edge on the nav added a second mark for one selection. Weight and size carry the hierarchy now, with the secondary colour kept at body contrast, so a long settings page reads calmly |
| 2026-10-15 | Owner decision: the agent bar drops Attach, Broadcast and New chat, and its Files button now toggles the file tree column (its own path-picker popover is gone); the titlebar's file tree icon is removed | The owner barely used them, and each duplicated a better home: dropping a file on a terminal or the tree's Insert path covers Attach, Multi Task covers fan-out work without pasting into plain shells, typing `/clear` covers New chat, and two file browsers (a popover and the column) plus two toggles for one column was one too many |
| 2026-10-15 | Owner decision (dogfood): window glass on every theme, in either appearance, with an Off / Soft / Clear setting; the sheet loses its right and bottom margins and the pane column rounds off against the sidebar with a hairline; borrowed terminal palettes sit on their theme's own base. Amends Themes, Frame, Sheet and Window glass | Glass only on a dark Mac read as a missing feature for anyone on a light one, and a fixed 85% frame was barely translucent. The 8px margins spent space on a frame the eye did not need, while the sidebar and panes met with no visible edge. A navy or red theme over a borrowed grey terminal looked like two different apps |
| 2026-10-16 | Owner decision: a bot without a picture is its Mochi character ("Mochi Orb Crew v2", drawn by Grok), the one of its identity colour slot, replacing the four shapes with a face. The characters move: idle breath, blink and one signature twitch; a quicker hop while the bot runs; blink only at 24px and under; paused off screen; still under reduced motion. Amends Avatars and the Motion rule's "only perpetual motion" | The owner picked the crew from a design contest ("go ahead as it is"); a character tells bots apart better than a coloured shape, and its motion says which bot is busy without a word |
| 2026-10-16 | Owner decision: per-bot models. A bot's profile picks the model and effort it thinks on and its workers' model and effort, each a text value with a muted Change (model combobox + effort Select, Cancel and Save), between the repository and on/off lines; Settings › Bots' list rows and the group dialog's bot rows add one muted, truncated note of what is set (e.g. "haiku (latest) · workers opus (latest)"), nothing when both are on the defaults. New Coordinator, Issue and Researcher bots think on a fast model, new Developer and Reviewer bots' workers on the strongest; existing bots keep theirs. Amends the profile's item list only | The owner could not choose models per bot; a one-line note keeps the list scannable without a column, and the profile stays a list of lines with no new control style |
| 2026-10-16 | Owner decision: a bot's profile shows Today — each of its limits (turns per hour and day, worker time, running workers, the queue) with what is used of it, and one line on top naming the first that stops it, in a fixed order | A bot has four separate limits plus a queue cap, and the owner could not tell which stopped it: the reviewer had 26 turns left but no worker time and a full queue, and looked simply stuck. The limits stay as they are; they are made visible |
| 2026-10-18 | Owner decision: photos in Bots messages, from the desktop composer and the phone. A muted picture button beside "+", staged chips and sent thumbnails in Chat view's 2026-09-25 grammar, the full photo in a dialog; no new colour or control style | The owner sends screenshots and photos to bots from the phone; the bot sees the photo itself in its turn, and the desktop draws what was sent the way Chat view already does |
| 2026-10-20 | Owner decision: window glass on Windows 11 (acrylic). Windows 11 22H2+ gets the acrylic backdrop under the same Off / Soft / Clear setting, switched at runtime, with its own coverage numbers (light looks paint more so acrylic does not read grey) and a transparent caption-button strip; Windows 10, older Windows 11 builds and Linux stay opaque, and the setting says why there. Amends Window glass | A live prototype on Windows 11 showed acrylic blurring the desktop much like macOS vibrancy, staying on while unfocused, with clean caption buttons over a transparent strip; Mica read almost opaque. |
| 2026-10-21 | Owner decision: Windows glass keeps text legible over any backdrop. On Windows the frame and sheet coverage is derived from each theme's tokens so the secondary text keeps 4.5:1 and the muted text 3:1 (primary 4.5:1) in both the frame and the sidebar over a pure white (dark theme) or pure black (light theme) backdrop seen fully through the acrylic; a theme that cannot within 90% coverage is opaque on Windows. macOS keeps its fixed numbers. Amends Window glass | Measured on Windows 11 build 26200 with a white window behind wmux: the dark Tint sidebar composited to #666668 and the secondary text dropped to about 2.3:1, so the owner could not read the sidebar or titlebar. The fixed numbers assumed dark acrylic stays deep, which it does not over a light backdrop |
| 2026-10-21 | Owner decision: a pane is linked across PCs by one share from the PC that accepts connections. On the receiving PC the share is a Needs you row of its own (no pane picker on the row; Accept… opens the link dialog with the other PC's pane fixed), counted with link requests, neutral apart from the one attention hairline and badge | Pairing, ticking the pane, a request from the other PC and an accept there took two machine switches; a share is the sharing PC's consent, and the receiver's Accept is its own. The dialog keeps "no pane picker on a request" for the row |
| 2026-10-21 | The share starts from the pane's menu: **Share this pane with <PC>…** (or **with another PC…** when several joined this one), shown only while a PC has joined. Its dialog names what that PC will see (the pane, its agent, repo and folder), two direction boxes ticked by default, one muted line on what happens next, and Share as the one primary; a reason it cannot share (older wmux, not connected, already linked, already shared with Withdraw) is a muted line, never a colour. When the other PC accepts, a toast says so and the link row names its pane; Unlink hides the pane again unless it was shown before the share or the list was saved since | One action on the sharing PC replaces ticking the pane in Panes to show and accepting a request. The checklist stays for showing panes without a share, with a hint pointing at the menu |
| 2026-10-21 | Owner decision: Plugins is a rail page (after Git) with a puzzle-piece glyph — a mantle catalog list (Signature, Catalog, Installed, Connectors) beside one detail with the permission list and one primary per state; Signature is a catalog data flag (Office today). Connectors lose their rail item and become the page's Connectors row; the `connectors` route redirects there. Settings › Plugins keeps only a link. Plugin rail items get their catalog glyph instead of the Workspaces one | One home for everything that extends wmux; the signature plugin is seen first; the rail drops an item |
| 2026-10-21 | Owner decision: a muted "Agent not set up · Set up" row at the sidebar's foot while no agent is ready (shipped in #2535) | The user who chose Later in the setup wizard keeps one quiet way back to it |
| 2026-10-21 | A bot's HTML file and an `html` block in the Bots chat get **Preview / Code** (a compact segmented control), not the preview tab's View source | The preview tab is a page opened to be read, so the source is a detour behind one button. Here the two views are peers in one place: a page opens as Preview, a chat block as Code, and one control switches either way |
| 2026-10-21 | Owner decision: Windows keeps the sheet's frame-side corner rounded. Maximized, the corner beside the rail and the titlebar keeps `--sheet-radius` with the hairline on the top and rail side; only the corners on the screen's edges are square. Under window glass the sheet's edge is a 10% text ink, not the opaque `--sheet-edge` | Maximized Windows rail pages showed a right angle where macOS and the terminal view show a curve, and the rail met the sidebar with no hairline. Over translucent acrylic the opaque hairline read lighter than the frame on tinted backdrops and vanished on light ones (measured on Windows 11, Paper) |
| 2026-10-21 | Owner decision: every theme's muted text (`--text-muted`, `--text-subtle`) reads at ≥3:1 and secondary text (`--text-sub`, `--text-sub2`) at ≥4.5:1 on its own surfaces: the sheet, the sidebar column, the frame and rail, and the row hover over the sheet and the column. Paper, Mono, Mono Light, Amber, Catppuccin, Monochrome, Stars & Stripes, Red Dynasty, Nightowl and Void were lifted by HSL lightness only, the least that clears every surface; their hue and saturation stay. Where a hand-pinned `--text-subtle` would have sunk below the lifted muted, it now derives from muted and sub like every other theme (Catppuccin takes Overlay2). `themeTextContrast.test.ts` pins the floors | Muted text on ten built-in themes fell under 3:1 even on the theme's own opaque sidebar (Void 1.66, Catppuccin 2.60), so labels, counts and metadata were hard to read |
| 2026-10-21 | Orchestrator decision (owner direction, recommended option): in a room or group chat with an enabled coordinator, an owner message that names no bot goes to that coordinator alone, which hands the work on; a message that picks bots goes to exactly those, and a room or group without a coordinator still reaches every bot. The recipients chip reads "To: <lead> ▾" (no fill: it is the default) and its muted line and the empty group's line name the lead. Amends Group chats and Composer; reverses, for a group with a coordinator, the 2026-10-15 group chat row's "the coordinator-only routing of an untagged room message is gone" | Woken together, every bot answered one message (four answers, some saying they had nothing to add), the coordinator restated what the others had just posted, and the work it promised to report never came back to it because it had not dispatched it. The chip names the lead, so the owner can see who gets the message, which was the reason the earlier routing was dropped |
| 2026-10-21 | Owner decision: a muted "Enjoying wmux? · Star on GitHub ×" row at the sidebar's foot, below "Agent not set up" in priority, plus a permanent Star row in Settings › About. It shows three days after first run and after 20 new agent sessions; each "Not now" doubles that number, restarts the count and adds a three-day cooldown (modelled on Orca and Superset). The star is one click through the user's own gh, else the repository page; no telemetry | Stars are how other developers find wmux, but a prompt that nags costs more than it earns. Asking only after real use, backing off on every no, and never asking again once starred keeps it to a few asks per user; gh makes the yes a single click without a new sign-in, and the counting stays on the machine |
| 2026-10-22 | Owner decision: Windows glass gives muted text a glass-only value. On Paper, Amber, Catppuccin, Monochrome, Stars & Stripes, Red Dynasty, Gruvbox Dark Hard and Void, `--text-muted` under `html[data-glass][data-platform="win32"]` is the opaque token moved by lightness only, the least step that passes the coverage gate; the gate judges that value, and the worst-backdrop model is unchanged. macOS and glass Off keep the opaque token. Mono, Mono Light and Nightowl stay opaque on Windows (their `--text-sub` misses 4.5:1 at the cap) | After the opaque contrast lift, eleven themes were still opaque on Windows because muted text sized for the opaque sidebar missed 3:1 over the worst backdrop even at 90% coverage |
| 2026-10-22 | Orchestrator decision (owner direction, recommended option): the selected row (`--selection`) joins the surfaces of the 2026-10-21 contrast floors, so muted text reads at ≥3:1 and secondary text at ≥4.5:1 on it over the sheet and the column. Paper, Mono, Mono Light, Amber, Catppuccin, Monochrome, Stars & Stripes, Red Dynasty, Nightowl, Gruvbox Dark Hard and Void were lifted again by HSL lightness only, the least that clears it (at most 4.5%); Nightowl's and Stars & Stripes' pinned `--text-sub2` moved with them so sub2 stays above subtle. The `--selection-hover` fill (a selected Fleet card, a hovered needs-you row, a hovered chip or button) draws muted text as `--text-subtle` instead, which reads at ≥3:1 there; the global tiers are not lifted for it. The stronger `--selection-emphasis` fill (an open chip, a pressed or active button) draws muted text as `--text-sub`, since subtle falls under 3:1 there on Mono, Amber, Nightowl and Gruvbox Dark Hard. The Windows glass-only muted values were re-derived from the new tokens by the same least-step rule: Amber, Catppuccin and Gruvbox Dark Hard no longer need one, and Mono now passes the Windows glass gate with its opaque tokens. Amends the 2026-10-21 contrast row and the 2026-10-22 glass row | Selected rows were never measured: on Gruvbox the selected row's muted text read 2.61:1, and on ten themes the largest selection mix that passed was the 5% hover fill itself, so lowering `--selection` alone would have merged selection into hover. Holding the 15% fill to the same floor needed lifts up to 8% and pushed muted into subtle on Amber and Gruvbox |
| 2026-10-22 | Owner decision: Windows glass draws muted and secondary text exactly as macOS glass does, from each theme's own tokens with the same hover, selected and emphasis fills; the glass-only muted values of 2026-10-22 are withdrawn. Windows keeps its derived coverage (2026-10-21), so a theme whose own text misses the gate at the 90% cap is opaque on Windows: Paper, Mono Light, Monochrome, Stars & Stripes, Red Dynasty, Nightowl and Void. Amends Window glass | Asked to make Windows glass match macOS. The extended check showed that any fill under a row (even the 5% hover) pulls the glass-only muted back under 3:1, so the lift only moved the problem; and macOS's fixed numbers on Windows would bring back the illegible sidebar over a white window that the 2026-10-21 decision fixed. Same text everywhere, with Windows opaque where it cannot stay legible, was the owner's choice |
| 2026-10-22 | Owner decision: the Remote page is the one place PCs are connected. Connect a PC gains a LAN tab (the LanLink PIN pairing, moved from Settings); Settings › LAN keeps the LanLink and A2A listener switches plus a link to the Remote page, and its A2A invite, join and PC lists are gone. PC rows stay keyed by the A2A hostId and never merge across transports; each says what this PC allows that PC, with a slot kept empty for starting new agents. The A2A invite stays 8 characters, shown grouped as ABCD-EFGH for reading out while the whole invite stays what is copied; a PC known only as a joiner reads Disconnected with its last-seen time | Connecting a PC lived in three Settings sections and on the Remote page at once, so it was unclear where to start or where a PC went. One page, one dialog keeps every way in together; the security limits (the 10-minute invite, attempts and backoff, the 2-minute PIN and its 5 failures) are unchanged, so the code length is too |
| 2026-10-23 | Owner decision: voice dictation. A mic button in the Chat view and Bots composers (the text goes in the box, never sent), a one-time consent before the speech model is downloaded, and, for terminal panes, a rebindable "Dictate into this pane" shortcut and palette entry with an in-pane corner chip instead of a header button. Amends the Bots composer's "No microphone" | The owner dictates prompts instead of typing them. The pane cluster is fixed at five buttons, so the pane gets a key and a palette entry; a toggle rather than hold-to-talk because a held chord through a long sentence is awkward and keyup on chords is unreliable |
| 2026-10-23 | Owner handoff: Tailscale easy connect. The Remote page's This computer band gains the four-check Tailscale checklist (installed, signed in, this PC on the tailnet, the other device visible), each failure with exactly one button that only opens the download page or the Tailscale app, or unfolds how to sign the other device in. A connection over the tailnet checks Tailscale first and fails at once with the reason and that button. A PC connection in use (an A2A PC with an active link, an attached workspace share) that drops gets one warning toast once the drop outlasts its grace (A2A 16 s, the first four redials; workspace share two failed polls in a row), naming Tailscale only when the connection's own address is surely Tailscale's (a `*.ts.net` name or a peer its status lists), and the toast goes away when it reconnects; phones are out. A silent A2A drop is seen after 40 s with nothing from the other end, on both sides of the pair (the side that was joined ends a stream whose joiner stopped pinging), so it is reported by 56 s | Getting two machines onto the tailnet was a sequence of unexplained timeouts. One glance says which step is missing and one click opens the place to fix it, while signing in and connecting stay the person's own act. The grace keeps a reconnect blip silent |
| 2026-10-24 | Owner decision (chat view G2/G5): each chat view carries a neutral kind badge, "Terminal-linked chat" (chat 1) or "Chat only" (chat 2), with a hover line; chat 1's approval note reads "Waiting for your approval. Answer in Terminal". The Terminal / Chat switch is labelled "Show as chat", and the first Claude or Codex start in a pane asks once per agent "Show this as a chat?" (Show / Keep terminal); users who already set the chat view are never asked | Two chats looked alike and the approval note read like an error. Asking once, at the moment an agent first runs, finds the chat view for new users without changing anything for people who already chose |
| 2026-10-25 | Owner decision (roadmap R2): Rewind gets a button on the agent toolbar after Schedule, besides its pane ⋮ menu item. It shows only for a Claude terminal and is disabled while Claude is mid-turn, with "Claude is working" as the tooltip; a draft or an open prompt is still refused at click time with the same toasts as the menu. The onboarding toolbar step names it | When an agent broke the code, people asked the agent to undo it and made it worse, because Rewind sat in a menu they never opened. A sixth pane-cluster button would break the five-button width contract; the toolbar is already the home of session verbs such as Schedule, and the onboarding step covers the bar being hover-revealed |
| 2026-10-25 | Approved bot acts are carried out (comment, issue_create, issue_close, pr_close); text acts are button-only; the decision echoes the payload hash. The card shows what Approve does, the target's title in a `text` block and each published text whole in its own `wmux-payload` block; the answers row reads Doing it in {n}s with Undo, Doing it…, Checking whether it went through…, then Done (`--accent-green`) or Not done: … (`--accent-red`) | An approval that only recorded the answer left the owner to do the act by hand; a public post under the owner's name is approved only where its exact text is in view, and the hash ties the phone's Approve to the bytes it displayed |
| 2026-10-25 | Chrome profile for unbound workspaces: in the workspace's right-click Chrome profile submenu, an unbound workspace gets a first row "Use <name> (last used)" that binds that profile on click, and the default row reads "default (shared by workspaces with no profile)". Both are plain menu rows: no colour, no badge. The first time a browser call in an unbound workspace uses the shared default profile in a run of the app, one info toast says "This workspace has no Chrome profile, so the browser used the shared default profile." with a Use <name> action when a last-used profile exists; clicking the toast jumps to the workspace. Nothing binds on its own | Scheduled runs and agents in a new workspace opened the shared default Chrome, which is usually signed out, and nothing said why. The offer sits where the choice is already made, the toast comes at the moment it matters, and "no logins" is not claimed because the shared profile may be signed in |
| 2026-10-25 | Owner decision: a workspace's repository is asked once. Main remembers each workspace's answer (`factory/workspace-repos.json`: its repository, or the owner's None) and new bots and teams there take it without asking; the suggestion reads the folder the workspace was opened on before its panes' folders (a WSL pane's Linux path read through its distro); a refused folder shows its reason and fix in one muted line under "No repository", and adding past it remembers nothing (only an explicit None is remembered); the folder the workspace was opened on decides alone when there is one; a remembered repository no bot holds is checked again before reuse and forgotten when it no longer resolves, and removing the workspace forgets it; when main cannot be asked or does not answer within ten seconds, Add makes the bot without a repository; Add, Add team and the first-run Start wait, saying "Checking the workspace's folder…", until main answers; whenever the workspace gets a repository (Add bot, Add team, the first run, a bot profile's Change) it is remembered, and when no bot held one before, its bots without one take it (once a bot holds it, a bot left with None keeps none), while a bot on another repository keeps it and a None takes no repository from anyone. Amends the 2026-10-14 row's repository line, and Add bot, Chat and First run | The owner linked a workspace to a folder and was then asked for the repository again for the bots, and again in each bot's profile: the suggestion read only the active pane's folder, said nothing when it was refused, remembered nothing, and a bot added before it arrived got no repository |
| 2026-10-26 | Owner-approved (security follow-up B0): a bot's profile gains New conversation between Pause and Stop — a neutral secondary with an inline confirm, its result a toast, refused mid-turn with "Stop the turn first". It ends the bot's conversation and forgets the saved one, so its next turn starts fresh; open cards and queued work stay. Amends the profile's control row only | A conversation that took in outside text refuses to save routines, jobs, workflows, plans and skills and tells the bot to ask the owner for a new conversation, but turning a bot off and on resumed the same one. The control sits with the bot's other turn controls, neutral like Pause because it removes nothing the owner sees, and asks in place because the conversation cannot be brought back |
| 2026-10-26 | Chat 2 runs Codex beside Claude Code: an Agent chip first among the new-chat composer's chips, fixed once the chat starts; Codex's model and permissions chips are fixed (its own default model, always Ask) | The chat-only view gained a second agent; the choice sits where the other start options (model, permissions) already are, and what Codex cannot change reads as fixed rather than missing |
| 2026-10-26 | Custom agents: a last section on Settings › Roles & fan-out, not a new tab. One ui-group of rows (name · command line · "Known by its process" and unattended line, a "Used by" line while a role or preset launches it, with Edit / Delete), "Add custom agent" as the last row, and an inline stacked editor like Fan-out presets (Name, Command, Arguments, First prompt flag, Model flag, Unattended flags, Process names). Edit opens in place of its own row and the list keeps its order. Delete is disabled while the agent is used. The section description states the limits: process-only identity, no screen status, approvals or resume. Unattended starts empty and empty means not offered | Custom agents exist to be picked by roles and fan-out, so they sit beside them. The same shapes as Fan-out presets keep one editing grammar on the tab. Stating the limits and never defaulting unattended keeps a user-typed CLI from looking as supported as a registry agent, or from running unattended by surprise; blocking Delete keeps a role or preset from silently launching something else |
| 2026-10-26 | An approved release is carried out. Its card's title names the tag, the repository and the short commit, and says it cannot be undone ("Publish release v1.2.3 of owner/repo at abc1234 — publishes a release, cannot be undone"; with a tag workflow, "Push tag … — starts its release workflow, cannot be undone"). The body is the bot's one line, one plain sentence of what Approve does, as whom and when, and that wmux cannot take it back, then "Marked Latest." or "Prerelease, never Latest." (with a tag workflow: "The workflow decides whether it is marked Latest."), then one plain line per workflow with no push filter that runs on the tag push as well ("<file> also runs on this tag push."), then what main read as plain lines (the default branch and how far the commit is behind its head, the checks on the commit, package.json's version), then a line naming the blocks and each published field in its own `wmux-payload` code block. Approve / Deny only, with the usual 10 s Undo; typed words, the chip and rules never approve it. The outcome card reads "Published release …" with its link, or with a tag workflow "Tag pushed — the release workflow is building it" with the Actions run linked when it can be read; nothing is tinted | A release is the one act that starts other machinery (a tag workflow publishes installers and packages), so the card states the commit, its checks and the version before Approve, and the hash covers every field that is published |
| 2026-10-28 | Owner-approved (Settings clean-up, part 3): terminal font size, font and cursor move from Appearance to the top of Terminal; the Settings › Plugins tab (a single link to the rail page) is removed, reversing the 2026-10-21 line that kept it. A row or note that only applies on another OS is hidden there (the agy accounts section off Windows, Start on login on Linux), and settings search hides it too; a row that works everywhere but is named after one OS reads in the platform's words (Finder, the Dock, ⌘G, macOS or Linux in About). A switch whose children act on nothing while it is off disables them: the pane ring's flash, and the Bots morning report and phone bot. A row that limits what bots may do (trusted authors, caps, the command reviewer, auto-merge) stays editable while the bots are off, so it can be set before they start. Accounts' quota switches are standard switches. The Company View toggle loses its default key (Ctrl+Shift+O, which it swallowed) and its Shortcuts row: it has opened nothing since #503; a key a user saved still binds and lists it | Settings read as cluttered: text settings sat on the wrong page, an empty tab took a nav row, macOS users read Windows-only text, and child rows looked live while their parent was off. Hiding by platform through the catalog keeps the row and its search hit in step |
| 2026-10-28 | Owner-approved (first launch): the first launch is one short welcome dialog — the agents (once one is signed in, only the signed-in ones, the rest under Other agents), the Claude Code MCP and hooks rows, the update switch — ending on **Open a folder…**, the one primary once nothing needs setting up; it opens a workspace on that folder. No sample task, no bot task and no statusline offer in it (the statusline stays in Settings). Nothing opens by itself after it: the spotlight tour and the keyboard cheat sheet are on demand (Settings › Setup and reset, the `?` prefix action), and the cheat sheet loses its Don't show again. A check marks done or installed only; a switch row has no glyph. Opening a folder completes the first run; Skip, Later, × and Escape only mark it shown, and closing a reopened wizard never rewrites that. Existing profiles keep their seen flags and never see the first run again | A design critique found a first launch that stacked a long scrolling wizard with two primaries, a four-step tour that pulled the user from Fleet back to Workspaces, and an automatic cheat sheet; a reopened wizard said a skipped sample task was "Already completed". A new user needs an agent and their project, and the rest is found when it is needed |
| 2026-10-28 | Owner-approved (quieter needs-you signal, after a design critique): one awaiting-input event is drawn as the sidebar row plus the rail's Fleet badge only. The titlebar's `N need you` chip is gone and needs you raises no in-app toast (the OS notification still fires while the window is out of focus). One word, "Needs you", in the sidebar, Fleet and the notification panel; Fleet drops "Needs input", "Needs your input" and the empty "The agent asks" block; a shell name is never shown as the agent. A needs-you notification row names workspace · agent and the question (or says no question text came); the panel's focused row is the neutral selection with the accent ring | One state was drawn about six times in three colours (blue toast, gold focus outline, orange) and four wordings, against the two-rendition cap. The rail badge stays over the titlebar chip because it is a number (no plural to get wrong), sits beside the Bots and Remote badges, and survives a collapsed sidebar |
| 2026-10-28 | Owner-approved (design critique, harden): the Git page and the Bots first run lose their dead ends. A repo with no origin remote opens the Git page on Worktrees (shown, never saved; a tab picked there is kept) and its Issues and Pull requests show a no-remote card with the `git remote add origin <address>` command to copy and Check again; the detail pane's "Select…" line shows only while a list has a row; the Worktrees summary line needs two non-empty sections; the rule before the Worktrees tab is gone. In the Bots first run, Start is the only button beside the name and Add a team and Start from a recipe… are one muted line of links; a folder with no origin remote a bot can push to reads as one plain line with Copy command and Show details instead of main's whole reason. Amends Git › Tabs, Worktrees tab and Detail, and Bots › Add bot and First run | The Git page opened on an empty Issues tab whose detail pane asked for a selection that could not exist, while the useful Worktrees tab sat behind it. The Bots welcome card showed a blocking-looking grey paragraph with the full folder path and set-url instructions, and three equal buttons competed for the first action |
| 2026-10-28 | Connect a PC: showing the Invite tab no longer turns the A2A listener on or opens an invite. Invite has a Create invite primary (Turn on and create invite while the listener is off, with a line naming the port it listens on); focus starts on the first field or primary, not the close ×; Connect is secondary until there is something to connect. Amends the Connect a PC dialog bullet | A design check found that merely looking at the Invite tab bound a port (and failed on one already in use) and wrote the clipboard. Showing a tab is not consent; the person turns messaging on by pressing a button that says so |
| 2026-10-29 | Owner-approved (clarify, after a design critique): one vocabulary and one shortcut notation. Shortcuts are written by one formatter (`displayCombo`): macOS modifier glyphs in Apple's order with no separator (`⇧⌘D`, `⌃B`), Windows and Linux words joined by `+` (`Ctrl+Shift+D`); `Esc` and arrow glyphs on both. A hint that names a key reads the live binding, so a rebound key is shown as rebound. Internal words leave the UI: Surface → tab, A2A → PC messages / messages between PCs, HQ → the bots' main workspace, merge lane → auto-merge, hook bridge → Claude Code hooks, Bypass (schedules) → Full access; raw ids (`bypassPermissions`, pty ids, hook event names, `mcp__name__tool`) are not shown. Commands and labels are sentence case; split commands say the result (Split right / Split down) | The same thing had three names and one shortcut had four spellings, some wrong (Ctrl on macOS, a ⌘ prefix that is really ⌃). Coordinator and Verifier stay: they are the role names on the Bots pages |
| 2026-10-29 | Owner-approved: one settings page per bot, opened by ⚙ in its chat header, its name pill, or its row in Settings › Bots; the profile popover and the Settings row editor are gone. A status strip, a section nav, form fields saved by one footer Save; actions act at once; a My Hermes bot's page leaves out Work and Connections | A bot's settings lived in two places that disagreed: name and limits only in Settings, engine, models and readiness only in the popover, the job empty in one and the starting job in the other, and a Manage that dumped the owner at the top of Settings. One page with one value per setting removes the disagreement; one Save makes clear when a change is sent, while the acts that were immediate stay so |
| 2026-10-30 | Owner-approved (old company mode removed): the Toggle Company View and Toggle message feed actions go with the components they opened, which rendered nothing. A key a user saved on either is dropped on load and no Shortcuts row lists it, and Ctrl+Shift+M (Toggle message feed's default) reaches the pane. Amends the 2026-10-28 line that kept a saved Company View key | Both actions opened components that drew nothing, and the components are deleted with the rest of the old company mode; a saved key bound to nothing would only swallow that key |
| 2026-10-30 | Owner-approved (mockup round 5): company mode's first UI. Make company…, Company settings… and Dissolve company on the workspace row menu; a company row shows its mission instead of the git line and hides the branch, PR badge and sync badge; the coordinator's row leads the roster with a muted CEO word in the agent-kind slot; staff titles come from the pane label | A workspace's branch, PR and sync come from whichever pane reported last, which says nothing when a company's panes work in different worktrees; the mission is what the row is for. The CEO word reuses an existing slot and style, and the pane label is already the name a pane is addressed by |
| 2026-10-31 | Owner-approved (mockup round 6, company presets): a company can be made in one pick from the + menu. Two built-ins, CEO + researcher + 3 devs (the owner's own shape: a CEO who orchestrates and writes no code, a researcher, developers not split by stack) and Lead + reviewer; each seat's agent is told its seat on its first turn | Making panes, starting agents and filling the company dialog by hand was the cost of every company. Agents that do not know their seat leave the company a set of empty roles, so the first message carries it. Seats on other PCs and saved presets come later: the other PC has to approve a start, and saving needs each pane's launch line |
| 2026-10-30 | Owner-approved (mockup round 5, board as a tab): company mode's board is a work tab in the company workspace, opened beside the CEO's terminal, not a rail page or sidebar view. Seats are the workspace's panes, so a pane between agent runs keeps its seat and its jobs | The owner rejected a board that took over the sidebar; a work tab keeps the CEO's terminal beside it and expands with ◫. Seating by pane, not by detected agent, keeps a job sent to a restarting pane on that pane |
| 2026-10-31 | Owner-approved (company done gate plan, "only the CEO or the owner marks done"): a task that reported back (`input-required`) to the pane that handed it out waits on that pane, not on the owner, so it is never needs-you: no attention orange, no Fleet report, out of the board's Waiting on you. It reads as working, its state word in muted text: Fleet "Reported, waiting on its sender", the board's seat line and job rows "Reported to CEO" (or the seat or workspace it went back to), the Git page "Next: CEO · report to check". A task handed out by a workspace with no pane, or reported to a pane that has closed since, still needs you. Applies to every agent-to-agent task, not only a company's | The owner was paged for a seat's report meant for the CEO, who checks it and marks the task done; the phone keeps its five ticket words |
| 2026-10-31 | Owner decision: multiview holds several groups, one on screen. A Ctrl+click from a workspace in no group starts a new group and saves the one on screen instead of dropping it; selecting any member of a saved group puts its grid back. A workspace is in one group at a time. Each grouped row carries a small grid-glyph number badge (rail: a corner number), numbered by the group's first row in the stored order; the group on screen reads in the accent, saved groups neutral. The badge is the row's only group marker: it replaces the 2px blue left border, which belongs to the color tag, and no edge bar is added. Groups persist in the session | One grid meant a second grid erased the first. The left border could not say which group and collided with the color tag; one marker per row keeps the sidebar rows free of a new edge (maintainer decision on #2906) |
| 2026-11-01 | Owner-approved (external sessions, placement B of the mockup): a coding agent started outside wmux (tmux, screen, zellij, ssh into this computer, another terminal app) that reports through the hook bridge is kept as an external session. One whose folder is a workspace's folder, or sits under it (the deepest folder wins; a workspace inside the session's folder never matches), is a row in that workspace's roster: the roster recipe with a muted `outside` in the agent-kind slot, its activity or where it runs, the time since its last signal. Waiting on you, it draws its question line in `--attention-text`, lights the workspace row as a pane's agent does (ring, hairline, Needs you, the question) and counts in the rail's Fleet badge. The rest sit in an **Outside wmux** group at the list's foot after Snoozed and Settled (their header recipe, open by default, the folder on a second line; folded, a muted count and `N need you` in the attention colour). A click opens a detail popover — state and question, Folder, Where, Last activity, a `tmux attach -t …` / `screen -r …` command with Copy attach command as the one primary only when tmux or screen is known (else Open a wmux pane here is the primary), and Hide. No new colour | wmux never shows or types into that terminal, so the row cannot jump to a pane: the popover says where the session lives and how to reach it. Joining the workspace keeps one list and one attention grammar (2026-09-27); the foot group catches folders no workspace holds |
| 2026-11-01 | Owner-approved (handoff mockup, board B): "Continue in another agent…" in the pane menu opens a small dialog with the other signed-in agents, the include-draft checkbox and the note preview, any time, not only at a usage limit. One note generator for every entry point | The post-limit handoff came too late to be chosen; the same path (new tab, note typed in, never sent) from the menu lets a person switch agents before the limit or when one is stuck |
| 2026-11-01 | Owner-approved (handoff mockup, boards A and C): at 90% of the 5-hour window (the pane's own statusline reading) the usage chip shows the share and the reset and opens the usage-limit card with the handoffs; nothing switches by itself. After a handoff at or near the limit, the tab it left offers to bring the work back once the limit resets, with a note from the other agent's transcript typed in, never sent | A handoff chosen before work stops loses nothing; bringing the work back closes the loop the owner otherwise did by hand, reading the other tab to tell the first agent what changed |
| 2026-11-02 | To hand out (owner decision 2026-11-02, insight 163): a main-process list of work nobody has been given yet, the first column of Fleet's board and a quiet folded section after Idle in its list, with an add form, item cards and a Hand out… popover that sends an item to an agent pane on this PC, a new worktree or a company's CEO; the item leaves the list once the agent has it, and an undelivered send puts it back | The next things to hand out lived outside wmux; keeping them beside the agents that take them, and picking through the existing send paths, closes that loop without a second queue or a new attention signal |
| 2026-11-02 | To hand out on the Company board (owner decision 2026-11-02, insight 163): the board shows the open items for the company's folder between Waiting on you and Seats, each with Fleet's Hand out… (the company offered as its CEO), Add a task… with the company's folder first, and "From To hand out" on a picked job; the section's place is provisional until the board's direction is chosen | A company's next work belongs where its CEO and seats are watched; the same list, popover and add form keep one way of handing out work, and the CEO's brief teaches the hand_out tool so the CEO picks from the same list |
| 2026-11-02 | A folder's company (owner decision 2026-11-02, insight 170): a company is kept in the folder's wmux.json under `company`, holding only its name, mission, standing orders, the CEO seat, and each seat's name, what it owns and its agent's registry slug; never a launch line, flag, environment, token, path or a seat on another PC. A refused company drops alone and is reported. It starts only from a trust grant that showed it (the review, or a save from the New company dialog, which trusts the bytes it writes); a grant that did not show it, from the wmux.json dialog or an older wmux, does not start it, and nothing starts it on its own | A company tuned in the New company dialog was lost once the dialog closed. The repository is where a team already shares its wmux setup, and the existing per-file trust keeps a checked-in company from starting before its seats and their first prompts are reviewed on this PC |
| 2026-11-02 | This folder's company in the app (owner decision 2026-11-02, insight 170, mockup option A): the + menu lists the active workspace's folder company first under Company; a pick opens its review while it waits for one, else the New company dialog filled from it, and the menu never makes it. The New company dialog saves its company to the folder's wmux.json from a quiet footer text button through an inline confirm, and stays open. The review shows each seat with its agent, what wmux starts and where it works, the mission and standing orders verbatim and, for a file not trusted here, the rest of it; **Approve and make company** is its one primary and makes the company only from the bytes it showed | A folder's company is made where the other companies are made, beside the presets. Reviewing it on its first start, from the copy of the file the approval covers, means every agent's first message is read on this PC before that agent runs. Option B, the company inside the wmux.json dialog, kept it away from the + menu where a company is made |
| 2026-11-03 | The whole file in the company review (insight 170 follow-up): a quiet **Show the whole file** below the review's groups reads wmux.json again and shows it whole, only while it holds the bytes the review opened on; each character a reader would not see is shown as its code point where it sits | Approve trusts every byte of the file, and the groups list only what wmux reads from it: a key it does not know or an entry it dropped was approved unseen. Showing the file itself covers whatever wmux does not parse; marking the invisible characters keeps the view the bytes the grant binds, and a list of dropped entries would need the parser to report each one |
| 2026-11-03 | Owner-approved (agent marker mockup): agent identity colours, the second exception to "colour carries state only". While agents drive other apps, each one's halo, name pill and pointer on screen wear its own colour from a ten-fill palette (slot 0 the attention orange, red left out, dark ink ≥ 4.5:1 on every fill), and that pane carries the same colour as an 8px filled dot before its tab title and before its workspace's name on the sidebar row (at most three, then "+N"), once it has used computer use. The palette is used for nothing else | With several agents on one desktop, a marker on screen has to say which pane it belongs to at a glance; a name pill alone needs reading. One colour per agent, kept until wmux quits, makes the marker and the pane one thing. Red stays the error colour, and confining the palette to markers and their dots keeps every other colour a state |
| 2026-11-04 | Owner-approved: Hangul renders in a bundled Pretendard subset after each look's Latin face | Windows' Malgun Gothic fallback was taller and had no 500 weight |
| 2026-11-07 | Owner decision: the Fleet list can be grouped by device (Group by Status \| Device, list only, saved with the session; Status stays the default). Needs you stays one section on top with each row naming its device; the rest sits under a sentence-case device head (this computer first, then the PC rail's order) with its running rows and its own Finished and Idle folds; a disconnected PC keeps a row-less head with how long ago it answered. No map, lines, per-device colours or boxes | With agents on several PCs, the status list mixed them, so "what is running on the office PC" meant scanning every row's host glyph. The one Needs you section keeps decisions in one place and its count single |
| 2026-11-12 | Owner decision (#3283): macOS glass keeps text legible over any backdrop, as Windows has since 2026-10-21. The coverage is derived from each theme's tokens on both platforms with the same contrast floors and 90% cap, and the same backdrop model except on macOS, where a theme is judged over #808080 from the measured materials (so every dark theme keeps glass on macOS, and only Paper and Mono Light are opaque there); macOS's old fixed numbers become its floors, the hued themes' included. A theme that cannot is opaque on macOS too (the setting says why), and with it the app's appearance goes back to the system's. Amends Window glass and supersedes "macOS keeps its fixed numbers" in the 2026-10-21 row | The dark Tint sidebar over a white window on macOS composited to a light grey at the fixed 25% / 6%, with the secondary text near 1:1: the same failure the 2026-10-21 decision fixed on Windows. With the white backdrop seen fully through, five dark themes would have gone opaque on macOS although the measured materials let only about 17.5% (dark) and 10% (light) through |
| 2026-11-18 | Owner-approved (phone-only pairing mockup, a–c): pairing a phone is one modal, the Pair a phone dialog — readiness, name, View only / Can type with its shared-access notice in place, then the QR, then connected — mounted once and opened from the Remote page header, the Phones heading, the empty state and the sidebar's Remote menu. The Remote popover becomes Other computers plus two buttons, Pair a phone… and ⚙ Phone access settings… (settings only, no pairing; the Remote page's line button is the same settings view). The four-step wizard, the popover's phone card and its Connect another computer card are retired; a computer is connected from Connect a PC… | Pairing lived in three places (the popover's phone card, its computer card and a four-step wizard inside a 288px popover), and the popover mixed one-time pairing with standing settings. One focused dialog per pairing and one settings surface make each question one place |
| 2026-11-25 | Owner-approved chat view revamp (compared with Orca's native chat): (1) a settled turn folds its work into one line under the prompt and only the answer stays open, the running turn stays open; (2) a run of tool calls is one sans sentence, a single call shows its own command, paths are relative to the chat's directory, mono only for commands, paths and patterns (supersedes "flat mono log lines" for the chat view); (3) no green check per finished call, at most one muted check per run, red for failures; (4) the "Chat only" badge moves into the pane header | Owner: the view was "a mess, unusable". Every row of every turn stayed open, so the answer was buried under its own work, read as a block of terminal text, and spent colour on a column of green ticks. The badge's row pushed content under a hard edge. Folding the work behind the receipt makes a settled turn read as prompt, one line, answer; the work is one click away |
| 2026-11-25 | Follows from the row above (not a separate owner decision): a failed call rides inside its run and is counted in red on the run's line (amends the 2026-10-05 "failures never fold"); approvals that wait, questions, notices and replies still never fold. The waiting approval is pinned over the composer with its command shown verbatim (a destructive command reads red and defaults to Deny). From the card, the composer or the transcript (not the find box), Esc denies and Cmd/Ctrl+Enter allows, neither while the composer holds a draft, typed text or a staged file (both keys stay the composer's there); a destructive call has no allow key, only a click or Enter on its Allow button, and its hint names Esc alone. The default answer takes focus only in the active pane, and only when focus is already in the chat and not in a text field; an answer hands focus to the composer, so the next card is answered from the keyboard too. It leaves a muted receipt on its row | One run is one line, so a failure inside it has to be visible on that line, not by breaking the run apart. An approval scrolled out of view held the turn with nothing on screen to answer it |
| 2026-11-25 | Owner-approved after the #3507 review: (1) while an approval or question holds the turn, the live footer's dot takes the attention colour (orange), as the sidebar's needs-you mark; (2) Find floats over the transcript's top right instead of taking a row; (3) a new chat's empty state sits right above the composer; (4) a call that a stop or the turn's early end cut short (or whose approval a stop cancelled) reads "Stopped" with a muted step mark, never the done check, and a denied call is left out of its run's sentence and counted apart ("1 denied"); a denied call on its own reads "Denied". Recorded with them: a decided approval's receipt (Allowed, Denied) is muted text with no green or red; chat prose is 14px (headings 16 and 14, code 13); http(s) links in chat answers are clickable and open in the browser | A waiting turn read like a working one; the find row pushed the transcript down; the empty state left the eye at the top while the cursor sat at the bottom; an interrupted or denied call read as done. The receipt colours, prose size and links were visible changes of the same PR not yet written down |
| 2026-11-29 | Owner-approved (#3273 item 1): the Sidebar's workspace groups indent their open rows one step on the `--border-soft` guide the nested fan-out tasks use, and the app-started task group's caption is shortened to "From the app" so `From the app · 1 task` fits inside a group at the default width. Bots-page folders stay unindented: only the Sidebar mixes grouped and ungrouped rows. Amends Bots › Folders and Sidebar › Groups | A group's last row and the ungrouped row right below it sat at the same depth, so nothing showed where the group ended |
| 2026-11-30 | Owner-approved: theme mode Light \| Dark \| System with one light and one dark theme; System follows the OS appearance live (terminals included) and leaves the app appearance unforced so it can read it; saved sessions migrate to the fixed mode of their theme's polarity | A hand-picked theme ignored the OS's light and dark schedule; nobody's look may change on upgrade |
| 2026-12-07 | Pending owner approval: a bot's Who can ask row group (Work section), the `access_request` card as an unfolded wmux bubble with per-row secondary Deny / Not now / Allow…, and the grant confirm in the connection confirm's dialog shape | Owners choose whose issues and PRs wake each bot and answer the people it did not take; the confirm says what such a wake can reach before anyone is let in |
| 2026-12-04 | Owner direction: the chat view's reading type is set once as `--cv2-*` tokens (Typography › Chat view reading type): a 22px prose line, 12px between paragraphs, 4px between list items, headings 18 / 16 / 15px, 32px above each prompt, a roomier prompt bubble (8px 14px, at most 80%), code blocks at 12.5px with 14px / 12px padding and a 10px radius, inline code 12.5px, tables 13px. Supersedes the 2026-11-25 row's "headings 16 and 14, code 13" | The transcript ran list items together, set a level-two heading at the body size, packed code tightly and left little room between turns. Tokens keep the sizes in one place, so a later tune changes one line |
| 2026-12-07 | Look around: a row group in a bot's settings › Work and a Suggestions strip above its chat's working rail, with a muted line under the composer while a started suggestion's words are in it (Components › Bots) | New surfaces in the existing grammar (the 140px-label rows, the rail's padding, `--line` bordered rows); text only, colour still carries state only |
| 2026-12-08 | Owner decision (option A): a bot routine in Schedules selects into a detail pane with Run now, Pause or Resume and Delete (with the schedule's delete confirm); the profile's routine lines open it. Amends "nothing here edits them" (Schedules › Bot routines) | The owner needs to stop, run or remove a bot's routine without asking the bot in chat. The detail pane is the existing schedule grammar, so there is no new surface and no actions crammed into the 300px list |
| 2026-12-08 | A routine's "Couldn't start" card gains one secondary Run again; once used the card reads "Ran again" and takes no second use (Components › Bots) | The owner sees why a routine did not run on the card itself, and the card is where they act on it. One use per card, recorded by main on the card, keeps a stale view from starting the routine twice |
| 2026-12-09 | Hand to bot (PR-17b, orchestrator decision under the owner's delegation): a chip and card in the tab strip's flow, a hand word in the sidebar roster and Fleet, the Hand to bot… dialog and a Handed panes row in a bot's settings (Work). Drive's word is `--accent-yellow`; Watch is muted. The plan's in-pane strip is not built | The owner always sees which bot can read or type in a pane, where it already looks for a pane's state. A chip keeps the terminal's height (a strip would be a new row inside the frame). Typing is the caution state: another hand can type here, which the owner should notice without it reading as needs-you |
| 2026-11-30 | The workspace profile dialog (sidebar row › Configure profile…) gains a **Shell** field, a native `Select` between Environment variables and Startup command, with the field's one muted hint line. Its first option is "Global default" (saves nothing); then each shell the app detects, by the name the global Default shell picker shows; after WSL, one "WSL (<distribution>)" entry per installed distribution (plain WSL follows Terminal › WSL distribution). A saved choice the app no longer detects stays selected as "<shell> (not found)", and new terminals fall back to the global default with one warning toast per workspace and choice in a run instead of failing to start; a choice the app cannot confirm (detection returned nothing) also starts the global default, without the toast. A folder inside WSL still opens in WSL, as it does over the global default. No new colour, badge or control style | The profile already set env, the startup command and the folder for new terminals; the shell was the missing one. It lives in the same profile, so it adds no new place a shell can be set from, and the not-found label keeps a removed shell visible instead of silently reverting it |
| 2026-12-09 | Owner-approved (inbox plan D1–D3, D5, D6): the notification panel becomes the Inbox. Needs you (bot to-dos, A2A tasks waiting on input) sits above Everything else (notifications, bot news), under the pinned security notices; bare-letter row keys inside the list (J K U E X, Shift+Esc; E archives); a bot to-do is opened on demand and adds no count, rail item or badge; pick mode shows a news row's checkbox on hover or focus, with Mark read, Mark unread and Archive in the header while anything is picked. Enter jumps to the source; nothing is answered in place | What waits on the owner was spread across the Bots badge, chat cards and an A2A ticket dot with no list. The panel already floats over every page, keeps the record and says Needs you, so growing it adds no rendition. Letter keys stay inside the focused list, so no terminal sees them, and they are matched on the physical key so a Korean IME does not swallow them |
| 2026-12-11 | A connection gains "Max calls per task" (default none: no limit). A signed-in connection's gateway counts a task's forwarded calls per connection and refuses one past the limit without forwarding it, with "<connection> reached its limit of N calls for this task. Do not retry; report back."; the task's rows and work item show the count and "limit reached" (Components › Bots). Phase 2 — a declared cost per tool and a credit ceiling — is not built | An unattended worker could loop a paid tool on the owner's account. Main only sees the calls it forwards, so the field is offered on remote connections and counted for signed-in ones; a resumed worker of the same task goes on counting |
| 2026-12-11 | Delegated decision (#3033): a Bots-page folder's rows sit one step in on the `--border-soft` guide of the Sidebar's workspace groups (9px, rows 4px past it); unfiled rows keep the list's depth. Amends Bots › Folders and Sidebar › Groups (2026-11-29: "Bots-page folders stay unindented") | Unfiled rows below a folder sat at the same depth as its members and read as part of it; the two lists now draw a group the same way |
| 2026-12-11 | A pane with messages wmux holds for it shows one `N held` chip in the tab strip's flow beside the Paused and Hand chips, in `--text-sub` with no colour; the pane that sent the task shows the same chip with "Waiting for <receiver>" (Components › Held chip) | A held message used to be invisible until it was typed, and lost on an app restart. Now it survives the restart, and both ends of the task can see it waiting. It is quiet because wmux, not the person, acts on it |
| 2026-12-18 | Fleet's Ready to review row adds "Waiting on checks" / "Checks failed: <names>" from main's grade of the PR the task's report named, as plain meta text; the row is never hidden for it. The "ready for review" line to the pane that started the fan-out waits for those checks, up to Settings › Git safety "Wait for checks before ready for review" (30 min; 0 = at once) | Done means green (#1904): a task whose PR is still red or running read as done. Text, not a colour or a hidden row, keeps close, merge and Create PR one step away while saying why it is not done yet |
| 2026-12-19 | The Inbox lists Claude plan dialogs and browser help requests as Needs you to-dos: `<workspace> · <agent> · Plan` or `<workspace> · Browser help` over one plain line, a muted icon, no countdown, no colour. Enter opens Fleet › Approvals on that item; nothing is answered in the Inbox. While a plan to-do lists a pane, that pane's newest Needs-you notification row is hidden (the bell still counts it while unread). MCP permission prompts and A2A run requests are not listed: their modal dialog is already on screen over the panel. A pane's ordinary terminal prompt stays its Needs-you notification row. Amends Components › Inbox | One list of what waits on the person. These two were listed only in Fleet. Jump-only keeps one resolve path per source and the dialog plus Fleet as the two renditions |
| 2026-12-19 | A local pane whose agent waits on a terminal prompt (a permission or "Do you want to proceed?" dialog, an AskUserQuestion, a PreToolUse gate) is a Needs you to-do: `<workspace> · <agent> · Prompt` over the fixed line "Waiting on you in its terminal.", a muted terminal icon, no countdown, no colour, and no screen or command text. Enter goes to the pane; nothing is answered in the Inbox. It leaves when the pane stops waiting, wherever the prompt was answered. One row per pane: a plan to-do, else a prompt to-do, else the notification row. The pane's newest Needs-you notification row is hidden while a to-do lists it (the bell still counts it while unread). A turn that ended on a question and a shell command waiting on stdin stay as they are. Remote panes and bot workers are not listed. Like Fleet, notification mutes do not hide it, and it cannot be snoozed. Replaces "A pane's ordinary terminal prompt stays its Needs-you notification row" | A prompt is the commonest thing that waits on the person, and the Inbox showed it only as news that stayed after the pane moved on. The renderer already holds the pane's waiting state, so the row lives and leaves with no new IPC. A fixed phrase keeps command lines and secrets on screen out of a floating list |
| 2026-12-21 | Orchestrator decision (roadmap #1904): the Inbox gains a Catch up view, one row per pane whose agent finished a turn since the person last opened it, quoting the agent's own last message from the daemon's run history, with the outcome, the time and the pane, Enter going to the pane, and closed panes' runs listed but not jumpable. Amends Components › Inbox. On the 2026-12-19 rule ("a fixed phrase keeps command lines and secrets on screen out of a floating list"): Catch up quotes only the agent's own final prose, the hook's `last_assistant_message` (on a failed turn, the provider's error text), never screen text, a command line or tool input. It shows only after the person opens Catch up, clamped to 4 lines. The phone's run history already shows the same text. A turn with no such words shows a fixed line, never the daemon's placeholder as if the agent said it | After time away, the person had no single place to read what each agent ended on: the record existed for the phone but not on the desktop. Quoting, not summarising, keeps the agent's own words. A seen marker keeps the view to what is new |
| 2026-12-21 | Orchestrator decision (roadmap #1904, "the attention inbox as the first screen"): Settings › Notifications gains "Open the Inbox on launch", off by default. When on, the main window opens the Inbox once at launch, on Catch up when there are new turns, else on the Inbox list; the check does not move the seen marker, and it never reopens on its own. Catch up's Show all label now starts on the words' left edge. Amends Components › Inbox | A person who wants the Inbox as the first screen had to press Ctrl+I every launch. Opt-in keeps the default launch unchanged; opening once and never again respects a closed panel |
| 2026-12-22 | Owner decision (Bots UI, asked for the type size, how much text pours out, line spacing and where the bubbles sit): a bot's messages are text on the page with no bubble, across the column, its avatar at the run's start; the owner's stay bubbles on the right at 75% at most. Message text 15px/1.6 (was 14px/1.45), paragraphs 10px apart (6px), runs 18px apart (12px), the composer 15px/1.5. A bot message past 900 characters or 14 lines folds to 12 lines at most with Show more, when that hides more than a line. Replaces the 2026-10-14 bot bubbles and "in full (no Show more)" | Long bot replies filled the screen in small, tight type inside 78%-wide bubbles; text on the page reads like a document, the larger leading suits Korean and English alike, and the fold keeps one reply from burying the rest of the chat |
| 2026-12-23 | Owner-approved plan: the Bots first run follows how bots sign in. With Bots set to a Claude API key, a usable saved key is enough and no Claude sign-in is asked for; with no usable key the panel says so in one line and offers Open settings (Settings › Bots), and Start waits. Subscription mode is unchanged. Amends Bots › First run | A person who had saved an API key was still told to log in to Claude and could not start a bot that would have run |
| 2026-12-23 | Owner-approved plan (Bots, a stopped bot recovers from its chat): a bot an error stopped until the owner brings it back, and a blocked workflow waiting on the owner, count as things waiting (the bot's row, its folder, the rail badge and the Needs you home). A parked bot's 1:1 says why above the composer with one button (its fix, else Resume); resting by the owner or until a time it says so muted. |
| 2026-12-23 | Owner-approved plan (one meaning for Stop): Stop for one bot becomes Stop and rest, and Stop all does the same for every bot, with Resume all in the page menu. This reverses the 2026-10-15 rule that routines a stop paused stay paused: resuming the bot from that rest brings them back at their next slot. A bot's own stop_my_work and turning the bots off keep that rule. |
| 2026-12-25 | Owner decision: a finished pane can blink as a whole. Settings → Notifications → Finished pane: Border (default, as before), Whole pane three times, or Whole pane until I look; `--accent-green` at 18% on the shared status clock, off whenever the clock stands still | The owner likes the blinking border and wants the pane itself to blink; 18% keeps the terminal's default text at 6:1 or better in every look |
| 2026-12-25 | Owner decision: a workspace can resume its agents by itself after a restart, chosen in its row menu (Resume agents after a restart); without a choice it follows the app setting. Through this choice Claude Code comes back in the permission mode it ran in, bypass included; through the app setting alone never in bypass | All or nothing did not fit: some workspaces should go on unattended after a reboot, others not |
| 2026-12-31 | Owner decision (picked from mockups): the Bots page gets a bigger, calmer look of its own. The bot's name and one live line head the chat; its answers are neutral bubbles, the owner's wear the bot's colour as a tint; cards and bubbles are flat fills without an outline; a notice is one sentence with one button and Details; work items are a grouped list; the composer is filled, with photos in its "+". Replaces the 2026-12-22 text on the page, the name pill, the avatar beside each run and the needs-you hairline on the page's cards. The owner's written spec of the same day, which wins over the mockup: approvals stay in the conversation as cards of one grammar, the header is two compact lines, at most one line stands above the composer at rest, and one side panel holds the rest. Suggestions are a row of chips; the working rail is gone (the header says the time and opens the turn's Stop; a line stands above the composer only while the owner's message waits); one side panel holds the terminal, the tasks, files and suggestions. | Two tidy rounds in November did not make the page pleasant: small type, outlines around everything and explanations of four lines in the chat |
| 2026-12-31 | Owner decision (same mockups): a bot's settings are one page of grouped rows, not eight sections behind a nav with a hint beside every field. A row has a name, one line and a value or a switch, and opens in place; what is rarely used is under Advanced; costs, surprising limits, what leaves the computer, what cannot be undone and who else may give the bot work stay in view. The footer Save shows only while something changed. Behaviour and saved data are as before | The page read like a manual |
| 2026-12-31 | Owner decision (chat view, chosen from mockups): answers 16px on a 27px line, a settled turn as one sentence that says what it did, one flat fill, one composer control for agent, model, effort and permission with the permission always visible, approvals as a short filled card on the composer with two 44px buttons and no orange border, the kind of chat in a tooltip instead of a badge, and one ⋮ in a chat pane's header (Component Rules › Chat view). Replaces the 2026-11-25 and 2026-12-04 chat view rows where they differ and the 2026-10-24 badge for chat 2 | The view was small, busy and outlined: up to eight composer controls at 11px, an approval announced three times, and a bypass word that vanished in a narrow pane |

### Desktop conversation view

Each local terminal surface can switch between Terminal and Chat without replacing
its PTY. Terminal remains the default and the fallback for unsupported agents.
Chat 1 follows the live agent's transcript and adapts assistant-ui's MIT-licensed
Thread component (a 44rem column, a scroll-to-latest control); its approvals stay in
Terminal. Chat 2's look is Component Rules › Chat view. Drafts survive view switches
within the same conversation. Keep the same Chat / Terminal switch in Minimal mode.

Chat feedback (2026-09-25, owner-approved): a file dropped or pasted into Chat
view becomes a composer chip (thumbnail, name, × or Backspace removes it) and the
sent message shows the picture; a refused file says why in one line. While a turn
runs, a neutral Stop button (never amber; Esc in an empty composer, never during
IME composition, except while an approval is pinned, when Esc denies it) reads
Stopping…, then Stopped or "kept running". A message sent mid-turn shows as Queued
until it runs. The thread anchors to the bottom: no empty reply row or reserved gap
under the latest prompt.

### Sidebar rows (2026-09-24)

- **Width:** 264px by default, resizable 220–400px from the inner edge (a 10px
  seam, `role="separator"`, arrow keys when focused), persisted, double-click
  resets. While dragging only a 1px steel guide follows the pointer; the width
  is committed on release, so terminals refit once rather than on every move.
  The titlebar's left segment follows the width. The compact rail stays 48px.
- **Workspace row:** status mark · name (13px) · collapsed summary · status
  word, all on the name line, so the line under it has the row's full width.
  The status word is `Needs you` (attention orange) or `Error` (red); it never steps
  aside for the hover actions. The collapsed summary is one status mark and a
  count per non-idle status group, most urgent first (the total alone when all
  are idle); it stays visible at rest — except on a row whose only agent is
  idle, where the chevron waits for hover or focus and draws no `1`. A
  needs-you row's second line is the agent's question (one line, plain text,
  full text in the tooltip and the row's accessible name) instead of the git
  line, with the actions at its end. On a narrow git line the branch keeps at
  least ~5 characters: the `+N −M` counts give way first (they stay in the
  tooltip), then the sync badge; the PR badge always stays. The git line uses the branch and worktree icons;
  no text glyphs that can render as emoji (⎇ ⊕ ⚠ ✓ ✗).
- **Agent row:** status mark · title · agent kind (non-Claude only) · muted trailer (live
  activity while running, else the pane coordinate) · muted subagent count
  while the agent has any running (`2 subagents`; nothing at 0) · elapsed time since the
  last activity, right-aligned (11px like the rest of the roster row, muted,
  tabular — the 11px metadata floor). A pending question
  keeps its own attention-orange second line. Stashed rows keep their status word (their
  proof of life, 2026-08-24).
- **Lease word** (owner approval 2026-12-09): after the subagent count,
  a muted 11px mono word for the named resource leases the pane's agent holds
  (`lease` tool): `holds sim:ios`, `holds sim:ios +1` for more, or
  `waits for sim:ios` when it holds nothing but waits in a queue or has one
  reserved for it. Holding a lock is not attention: no colour, no mark, no
  fill. Every name is in the tooltip and the row's accessible name
  (`Holds sim:ios, gpu · Waits for db/test`). A pane with no lease shows
  nothing. It has its own slot, so nothing takes its place: it stays beside
  a "Paused" or "Seems stuck" trailer and a "Waiting (provider)" status word.
- **Hand word** (2026-12-09, PR-17b): after the lease word, the handed
  pane's bot (12px-row avatar) and its state word, "Watching" muted or
  "Typing" in `--accent-yellow`, the bot and end time in the tooltip and the
  accessible name. It shows for a stashed pane too. A pane not handed shows
  nothing.
- **Agent kind:** no identity glyph. Claude is the default and gets no mark;
  any other agent names itself in muted 11px text after the title (its display
  name, e.g. `Codex CLI`, truncating before the title does), and only when the
  row has its own title that is not the agent itself — a `Codex` title beside
  `Codex CLI` would say it twice, and the title slot already is the agent.
  The trailer no longer repeats the vendor. Shells get nothing. A company's
  coordinator row puts a muted `CEO` in this slot instead (2026-10-30).
  The name stays in the tooltip and accessible name. Never a vendor logo or
  favicon (trademarks; written permission required).
- **Fan-out nesting:** a task workspace renders under the workspace that fanned
  it out, and inside it under the roster row of the pane that requested it
  (2026-09-27): `Workspace › pane row › tasks`, indented on a hairline guide.
  The pane row itself carries the group's fold chevron and a muted mono
  `⑂ N` count; folded with a task that needs you it reads `⑂ M/N` with M in
  attention orange (the only rendition while folded). Its ⋮ (revealed on hover or focus,
  like the row's `@`, named for its pane) holds `Show K finished tasks
  waiting for review` and `Close finished tasks (N)`. A pane with no tasks
  renders as before; an open pane whose agent ended keeps a muted row (no
  status mark) while it has tasks. Tasks are matched to the owner pane that
  holds the origin's surface now — a stashed pane included — else, for an
  origin without a surface, to its pane; never by pty id. Tasks with no such
  pane — the requesting tab closed, the GUI or the orchestrator asked, or the
  stamp predates origins — collect in one trailing group under the owner,
  with the rollup line below. Its name says who asked: `From the app`
  (the GUI), `Started by the orchestrator`, `From closed pane` (a pane origin,
  or none recorded), or `Other tasks` for a mix. Folding the roster folds its
  pane groups, so a task that needs you must still show: the roster holds
  open while one of its tasks is the active workspace, re-opens each time
  one more starts needing you (and does not fold when its owner moves to the
  background then), stays open while the workspace is being renamed, and its
  collapsed summary adds a muted `⑂ N` — `⑂ M/N` with M orange when M of them
  need you (said in its accessible name too). Fold state is kept per owner
  and pane and dropped when the pane or owner closes; the old per-owner key
  is carried over once. Nested task rows use their own hover group, so
  hovering the owner reveals none of their chrome. Pane rows keep layout
  order; a task that needs you lifts its owner in the Attention order. A group is open
  while its owner is active or one of its tasks needs you, otherwise folded; a
  user toggle is remembered, and a group always opens while one of its own
  tasks is the active workspace. A task row carries no "Needs you" word and
  no box (its orange ring and question line stay; the rollup names the count) and shows its shortcut
  hint only on hover — the indent leaves the name no width to spare. A rollup line (the "From closed pane" and "From closed workspace" groups) reads `N tasks · M need
  you` and draws nothing at zero; `· K to review` follows when K > 0 — a
  muted link (steel on hover) that opens Fleet with its first Ready to review
  row selected; "need you" is orange only while the group is
  folded (unfolded, the task row is the evidence). Its ⋮ menu holds `Close
  finished tasks (N)`: finished means every agent pane in the task reports
  complete (idle never counts); the confirm lists the tasks by name, each is
  re-checked right before its close, and the close is the task close path — a
  task with uncommitted or unpushed work is kept and the reason is said. The
  collapsed-row summary draws a running agent neutral, so a workspace spends
  one amber point, not two. Detached tasks are ordinary
  top-level rows; tasks whose owner is gone collect under "From closed
  workspace". The `wtask: ` prefix is dropped on screen only. Nesting trusts the task
  record and the fan-out lineage stamp, never the name. Task rows are not
  reorder sources or targets and carry no Ctrl+N hint.
  A task that a task started (#3021, once fan-out may go deeper than one
  level) nests under that task's row by the same grammar, one guide further
  in: `task row › pane row › tasks`, then the task's own trailing group. Each
  count, `need you` and fold rule above covers every task further down, so a
  folded group shows a task waiting two levels below it, and the whole tree
  takes its top-level workspace's slot in the Attention order. At one level
  nothing here changes.
- **Provenance:** a task row carries a muted fan-out glyph whose tooltip reads
  `Fanned out by <owner> · <you (GUI) | orchestrator | calling pane> · <time>`.
  In the sidebar the tree itself says who asked (the task sits under the
  requesting pane), so a task row carries no requester line and a roster row
  no `N requested` count (both from #1575, removed 2026-09-27); an audit-log
  pty id is never matched against today's layout. Fleet, which has no tree,
  names the requester on a task's
  row in every section, on an 11px muted line of its own under the meta
  line: `by <coordinate · pane name> · <workspace>`, workspace last so it
  truncates first. A closed requester keeps the same coordinate-first order.
  Inside a task workspace the titlebar's workspace name is followed by a muted
  `↰ <owner>` link (steel on hover) that jumps to the owner.
- **Order:** Manual (default), Attention, or Recent activity — the header's
  order button or Settings › Appearance › Sidebar. Attention: needs you →
  error (a failed turn: its own tier, so an old error never sinks below a
  fresh finish; Fleet still lists it under Needs you and counts it there) →
  finished (a turn that ended and was not looked at) → running → unconfirmed
  → idle; within a class the most
  recent event first. Plain `waiting` with no question is idle here, as in
  Fleet, and draws no "Needs you" wash or label. A fan-out owner scores as its
  most urgent nested task, so a task that needs you lifts its group. A
  workspace created in the last three minutes holds the last slot of the
  unpinned rows, so a new row lands at the end of the list. Rows never move under the pointer or keyboard focus: a re-sort
  applies after the list has been quiet for 3 s (at most 10 s after the first
  pending change), or at once when the pointer or focus leaves; adds and
  removals land immediately. The non-manual orders are display-only:
  drag-to-reorder pauses. Every row (not a nested task or a Snoozed/Settled
  row) shows the number its Ctrl+N jumps to, left of its name,
  in `--text-muted` and in every order; Ctrl+N follows the stored order, so in
  a sorted order the numbers can read out of sequence. Ctrl+9 is the last
  workspace (browser tabs), so the first eight stored rows show 1–8, the last
  shows 9, and the rows between show none. Sessions that never
  chose an order use Manual; an explicit choice is kept.
- **Pinned to top:** row menu › Pin to top / Unpin, in every order (not on a
  nested task row). Nesting wins: a nested task cannot be pinned, and a pinned
  workspace that becomes one leaves the group. Pinned workspaces lead the list and the rail in every
  order, in the order the user gave them, and never re-sort; only the rows
  below follow the chosen order. A pinned row carries a muted pin glyph
  (`--text-muted`, never amber) and no group header or divider — the glyph
  and the position are the signal. The group is the head of the stored order,
  so the Ctrl+N numbers, the rail numbers and the phone's `order` all read
  pinned-first. Pin, unpin and reorders
  inside the group apply at once (they are the user's own act, not a
  re-sort). Drag reorders inside the group in every order; in Manual a drop
  takes the target row's pin state, so dropping beside a pinned row pins and
  beside an unpinned row unpins. Pinning lands the row at the end of the
  group; unpinning at the top of the rest.
- **Resume agents after a restart:** a check item in the row menu, under
  Configure profile, on every local workspace. The check shows the state that
  counts: the workspace's own choice, else the app setting (Settings › Claude
  Code). The row itself carries no mark. Switched on while wmux does not
  start at login (macOS, Windows), one toast says the agents go on once wmux is
  opened, with Open settings.
- **Bookmarked:** row menu › Bookmark / Remove bookmark (or the palette's
  "Toggle bookmark for this workspace"), on any row. A bookmark
  never moves a row — order is the pin's job — and only feeds the filter's
  Bookmarked only check, where a bookmarked owner keeps its nested fan-out
  tasks. A bookmarked row carries a muted ribbon glyph after the pin's place
  (`--text-muted`, never a colour: a bookmark is the user's mark, not a
  state). Ctrl+N and drag keep the stored order while the check is on, as
  under every filter; a selected row it hides is called out like any filter.
  With nothing bookmarked the empty list says how to bookmark. Bookmarks
  persist with the session; the check, like every filter check, lasts for
  the session.
- **Changed since you last looked:** a 6px `--text-main` dot (never amber —
  Fleet's rule) after the name, on the workspace row and on the agent row,
  when an agent tab's status or pending question changed (any number of
  times, round trips included) since its workspace was last on screen and it
  now needs you or has finished. Tracked per agent tab, not per pane. On
  screen means the active workspace, plus the multiview grid only while the
  active workspace is in it, and no local workspace while a remote mirror is
  showing. It clears as soon as the workspace is on screen. On a turn that
  finished with no question it is the row's done dot (`data-sidebar-done`);
  that row draws no needs-you hairline (2026-10-07).

### Sidebar shortcuts and Agent dock refinement (2026-09-21)

Sidebar shortcuts appear in order: Search, Remote, Fleet. Search opens the
command palette. Remote opens a menu: Other computers, then **Pair a
phone…** (the app's one pairing dialog) and **⚙ Phone access settings…**;
Agent, Git and Channels remain in the tools panel. The compact sidebar
uses the same destinations with accessible names.

The 2026-10-05 rules for Moa's panel and the Agent conversation's composer
rows went with them in 5.0 (Decisions Log, 2026-10-12), and the room dock
that replaced them went on 2026-10-14: nothing docks opposite the sidebar.

### Fleet page (2026-10-05 list; a rail page since 2026-10-03)

Fleet is a rail page, not an overlay: it fills the sheet while the Workspaces
page stays mounted, full size and inert underneath. It is an attention list
(andon), not a map: one row per agent, in sections read from the sidebar's
own classification (`fleetAttentionClass`), so a pane cannot read
differently in the two places, and in the order `fleet_triage` returns,
with one exception in the attention sort. In Needs you, rows waiting on a
person (a question or a permission prompt) whose prompt cache is still
estimated warm come first, the one that goes cold soonest on top; the row
tooltip gives that estimated time. Cold rows, rows with no known cache
lifetime, error, stopped and unconfirmed rows, and every other section keep
the `fleet_triage` order. The workspace sort keeps sidebar order in every
section, with no warm-first step.

- **Sections:** Needs you (decisions only: input requests first, then
  errors, stopped supervision and unconfirmed panes, plus tickets waiting on
  a decision) · Final reports (Moa tickets whose final report is unread, a
  marked block of their own) · Ready to review (finished fan-out tasks, one
  row per task) · Finished (turns that ended and have not been looked at),
  folded to one `Finished N · newest age` row that expands · Running · Idle,
  folded to one `Idle N · oldest age` row that expands · To hand out (see
  below), folded the same way. A finished turn wants
  a look, not a decision, so it never sits in Needs you. A section head is
  sentence-case 12px text with a status dot and its count; an empty section
  is not drawn (To hand out is the one exception, below). Plain shells sit only in Idle and never keep the empty state
  from showing.
- **One count:** the Needs you chip and the Needs you head read the same
  two arrays (pane rows and decision tickets); the rail badge, the one
  global count (the titlebar has none), counts the same pane rows
  (`selectFleetSectionCounts`) and leaves tickets out, which the rail's
  tooltip says — so it matches the chip whenever no ticket waits on a
  decision. A polite live region announces the count when it
  changes, never when Fleet opens.
- **Row:** status (dot and word; an agent asking reads "Needs you", the
  sidebar's word), the title (an open ticket's title when the
  pane holds one, else the task or pane name), workspace · agent · role ·
  stash · lease (the roster's lease word, plain text like the role), the
  now-doing line, elapsed time under it and one
  verb (Respond,
  See result, Check, Open). One word for a finished turn — Finished — in
  the chip, the fold and the row's status. A row is a fill on hover
  (`--hover-fill`) and selection (`--selection`), never a box or a rule;
  keyboard focus is a 2px `--accent` ring on top, so a focused selected row
  shows both. Two buttons share the right lane, shown on hover or focus:
  details (a chevron that turns when open) and ⋮; both are pointer twins of
  keys (Space, Shift+F10) and stay out of the listbox's tree. A row's
  accessible name is its title, status, workspace and (for a question or an
  error) that text clipped. Rows never show terminal text, except an error
  row's last error line.
- **Stopped:** a row whose turn an interrupt ended (Claude Code's
  `Interrupt` hook, 2.1.335+) reads Stopped in place of Idle, and its
  now-doing line says who stopped it — "Stopped by you", "Stopped by
  another session" or "Stopped by system" — while the pane stays at rest
  (the status column is one short word wide). The dot keeps idle's
  `--text-sub`: who stopped a turn is a fact, not a state, and an interrupt
  is never a finished turn. Another session is not named, because the hook
  does not say which one.
- **Now doing:** the agent's tool, as a sentence in the activity mono. A
  running agent says what it is doing in the present tense (`Editing
  foo.ts`, `Running npm test`); a finished or idle one says `Last: …` in the
  past tense (`Last: Ran npm test`), from the last tool it ran, which
  outlives the turn's end. An agent that reports no tools (Codex, others)
  shows its last reply; a question shows in quotes and wraps to two lines,
  and a request with no question text (a permission prompt) shows no line —
  the status already says Needs you; a shell's name ("Zsh") is never shown as
  the agent;
  an error row shows the last `Error:` / stderr-shaped line of its terminal
  (mono), else its label; stopped and unconfirmed rows keep their label.
- **Completion checks:** a finished pane's evidence badge reads its most
  recently updated delegated task, only when that task completed. A newer
  working, failed or canceled task suppresses older success evidence. Missing
  evidence says "No verification reported"; failed checks use a red cross,
  partial or unverified evidence stays neutral, and only an entirely verified
  set gets a green check. Text names each state independently of colour. The
  tooltip and accessible description identify the agent as the source and
  list the reported checks, including failed commands. This does not change
  the task completion gate or claim that wmux independently ran those checks.
- **Filters and summary:** the line under the title leads with the filter
  chips — Needs you, Running, Finished, Idle, To hand out, Tickets — each with its count,
  hidden at zero; pressing the pressed chip shows everything again. Then
  approvals, LAN messages, account usage, the next schedule and phones
  watching, each only when it is not zero, and Settled. While Fleet is the
  page, the titlebar drops its own running count and usage.
- **Machine health:** under the summary strip, one quiet 12px line while
  this computer's memory pressure is warning or worse — `Memory pressure
  high · swap 9.2 GB · fseventsd 24 GB` (the state, swap in use, and the
  flagged system daemon, else the biggest holder). Only its 7px dot carries
  colour: `--accent-yellow` for warning, `--accent-red` for critical; the
  text stays `--text-sub`, no fill. An underlined **Details** opens the top
  three process names in place (mono, `×N` for several of one name,
  "system daemon over 8 GB" after a flagged daemon); the line's tooltip lists
  them too. Nothing is drawn when the machine is fine. Read locally, sent
  nowhere.
  When a pane's process tree is the largest holder of all, the line names it
  in place of the process: `Memory pressure critical · swap 9.2 GB · #w243-3
  14 GB, 212 processes`. Details then leads with **Panes holding the most**
  (the top three trees whose pane is open here, mono `#tag · agent  14 GB ·
  212 proc`, the pane's one-word label as its tag when it has one) with
  underlined **Pause** (**Resume** on a paused one), **Stop…** and **Go to
  pane** at each row's end, above the process names. Stop… confirms in the
  row ("Stops everything under the shell; the pane and its scrollback
  stay"); a refused act says why in one line. A tree wmux cannot prove is
  the pane's offers Go to pane only. Sizes are footprint on macOS, RSS on
  Linux; pane data older than two samples is dropped. The dot stays the only
  colour.
- **Detail area:** under the list — right after its last row, not pinned to
  the page's foot (the list scrolls once the two fill the page) — opened by a
  deliberate selection (an
  arrow move, the row's details button, Space) and never by the focus Fleet
  takes when it opens; Esc closes it before it closes Fleet. It shows the
  selected agent's last 20 lines of output (40 for an error row, its error
  line marked and scrolled into view) and, for a fan-out task, its
  Conversation beside them (stacked below 900px): read-only, oldest first,
  live, in the mantle fill. The sidebar's Tasks line opens Fleet on that
  task with the detail open. For a
  Needs you row the detail leads with what it asks, above the output: the
  question in full (never truncated; with no question text there is no
  "The agent asks" block at all), the numbered choices of the prompt
  drawn at the bottom of its terminal (read-only), then Open approval (when
  an Approvals row waits on that workspace), Reply… (the row's composer;
  never on a permission prompt) and Jump to pane. An error row leads with
  its last error line. Check (an error, stopped or unconfirmed row's verb,
  click or Enter) opens this detail in place instead of jumping.
- **Board layout (opt-in):** a List | Board switch in the header (and the
  same choice in Settings › Appearance, saved with the session) draws the
  same rows as cards in five columns — To hand out (the open items), Running,
  Needs you (with decision tickets), Finished (unread final reports, Ready to
  review tasks, finished turns; a task shows once, as its review row) and
  Idle — each headed by its chip's word, a dot and its count; an empty column
  is not drawn, except To hand out, whose head is the way to add to it (a
  status filter hides it). Nothing folds. A card is the row's content restacked (status and verb, then name,
  workspace · agent, the now-doing line) on a `--selection-subtle` fill, no
  border or stripe. ↑↓ / Home / End move in a column, ←→ to the nearest
  non-empty column at the nearest row; Enter, Space, the row verbs, filters,
  search and the detail area are the list's. The Tickets filter stays a list.
  The list remains the default.
- **Group by device (list only, owner decision 2026-11-07):** a Group by
  Status | Device switch in the header, shown only with the list (not on the
  Tickets filter) and saved with the session; Status is the default and
  draws the sections above. The board always groups by status. By device,
  Needs you stays one section on top across every device, each row naming
  its device in its context line (This computer, or the PC's name, in place
  of the "@host" glyph), so the one count is unchanged (chip, head and rail
  badge); Final reports and Ready to review stay where they are. Every other
  row goes under its device: This computer first, then the paired PCs in the
  PC rail's order, under the rail's name.
  - **Device head:** sentence-case 12px text. An 8px dot before the name,
    `--text-muted`: filled while the PC is reached, a hollow ring (a border,
    so it survives forced-colors) once it is not; a device is not a status,
    so never a status colour, and no per-device colour. Then the name in
    `--text-main`, its state and running count muted (`Online · Running 2`),
    the state in the PC rail's words for that PC: `Online` only while the rail
    draws it online, `Not a secure connection` (hollow ring) while it is
    paired over plain http, and no state at all while the rail has not said
    (not on the rail, not answered yet, one missed poll),
    and on the right its folds as plain text of the same weight open or
    closed, `Finished 1 folded ›` and `Idle 2 folded ›` (`Idle 2` while
    open, the chevron turned): no second row repeats a count. A fold has no
    fill, border or radius of its own; hover, selection and focus light the
    head as a row (the fold row's fill and 2px ring), so there is one
    boundary. Each fold is an option in the keyboard order, with its
    `aria-expanded`; open folds list their rows after the running rows.
    Folds are per device and kept while the app runs, like the status
    list's; a search or a status filter shows the rows and the count as plain
    text. A row under its own device's head drops the "@host" glyph.
  - **A PC out of reach** (the rail cannot reach it): its rows leave the page,
    from both groupings and the chips, since Open on them could not reach it;
    a Needs you row from it does not go on top. By device its head reads
    `Disconnected · 3h ago` (the age only once this run has seen it answer),
    then one muted line: `Last seen 3 panes, 1 needed you. They show here
    again when it reconnects.` (every pane it had, agent or plain shell; the
    needed-you count is agents only). It turns Disconnected on the tick the
    "Lost the connection" notice fires, never on one missed poll, and the rows
    are back as soon as it answers. A PC whose attachments here are all stale
    gets the same head, counting its last snapshot, unless it answered without
    them (a workspace gone from it, or a refusal) and the rail does not call it
    down. fleet_triage and the rail badge drop the same rows.
  - **A PC that needs pairing** (it refused this computer's credential): the
    same row-less head, hollow ring and muted text, no status colour,
    `Needs pairing · 3h ago`, then one muted line: `It can't be reached until
    it's paired again on the Remote page.`, where Remote page is a quiet
    underlined text link to that page (an option in the keyboard order).
  - A search or a filter narrows each device and drops row-less heads; with no
    agents at all the page stays the empty call to action. A device with
    nothing to draw has no head. Keyboard order is the drawn order. No map,
    connecting lines, per-device colours or boxes around a device.
- **Tickets:** Moa's delegated work, one row per job — a hand-off waiting for
  its click, or a WorkLink with its A2A task. A chat message is never a
  ticket. States: Queued, Working, Needs your decision (yellow), Done
  (green), Failed (red); finished tickets stay listed for a day. Moa is the
  operator's chief of staff, so a ticket interrupts only for a decision Moa
  cannot make and once with its final report: it joins Needs you while a
  linked decision is pending; when it is done or failed it sits in the
  Final reports block (never among pane rows, never in the Needs you count)
  until that report has been shown on a ticket the operator chose (it stays
  in place while selected; a selection that merely falls onto it does not
  count).
  Queued and working
  tickets are quiet: the Tickets filter and the pane's title only, no badge,
  count or toast; the rail and sidebar counts stay the panes'. A ticket's
  detail holds the request, the decisions still waiting (each opens its
  workspace's decision card), the result and its verification count (read
  back from the daemon's task record after a reload; that record keeps a
  finished task for 30 minutes, after which the ticket says the result is
  no longer kept, and that counts as the report shown), and Jump to agent.
  An unapproved hand-off never retitles a pane, and a ticket that names no
  pane titles one only when its workspace runs a single agent.
- **To hand out** (owner decision 2026-11-02): work nobody has been given yet,
  one list per PC kept by main; the owner and agent panes add to it, and a
  pick hands an item to an agent through the existing send paths.
  - **Column.** The board's first column, before Running: a hollow
    `--text-muted` ring (nobody has it, so no status colour), "To hand out",
    its count and a `+` icon button that opens the add form at the top of
    the column. It lists the open items only, newest first. Empty, it still
    draws its head with the `+` (an exception to "no dead gauges": it is
    the way in); a status filter hides it.
  - **List section.** In the list (the default) a quiet section after Idle
    holding the open items only, folded to one `To hand out N` row like Idle,
    open while searching or filtered to it; open, it ends in an "Add a task…"
    row. At zero it is still drawn, as one row reading "To hand out" with a
    quiet "Add a task…" action (the column's `+` in the list): an exception to
    "an empty section is not drawn", so the default layout has a way in. The
    To hand out filter chip carries the count and is hidden at zero.
  - **Add form.** A title (required, one line), the folder (the open
    workspaces' folders, the active workspace's first, or a typed full
    path), the agent (Any agent, then the installed agents) and an optional
    two-line note; Cancel, then Add (the primary). Enter adds, Escape
    cancels; main's invalid or full refusal shows inline under the fields.
  - **Card.** The title (13px, two lines at most), the folder in mono 11px
    as its last two segments (`…/a/b`, the full path as its tooltip and
    accessible name; the popover's header and worktree row read it the same
    way) with the agent it asks for (or a muted "any agent"), then "Added by you
    · 2d" or "Added by #ceo · wmux co. · 3h", on a `--selection-subtle`
    fill with no border, like the other cards (in the list, a row with no
    fill at rest). On hover, focus or selection the right lane shows **Hand
    out…**; ⋮ (and Shift+F10) holds Hand out… and Remove (an inline confirm,
    Cancel first and focused). Enter opens Hand out…; Backspace/Delete starts
    Remove.
  - **Hand out… popover.** The floating popover, anchored beside the card
    (under it where there is no room). Header "Hand out", then the title ·
    folder (mono) · "asks for <agent>". Send to an agent: the agent panes on
    this PC as `#name · agent` over `workspace · idle 8m` (or "running, gets
    it after its turn"), those that run the asked-for agent first, idle before
    running, with a muted right tag "this folder" when the pane works in the
    item's folder; a pane running another agent is dimmed with "not <agent>"
    and still selectable; a pane that needs you and a company's CEO pane are
    not listed. Start in a new worktree: when an open workspace's folder holds
    the item's, with an agent select. Give to a company: each company whose
    folder holds the item's ("its CEO briefs a seat; the seat cap applies");
    the pick sends the owner's task to the CEO pane, and that task is the
    item's job (its work link), so the item is out while the CEO has it.
    The footer: one muted line ("It leaves To hand out once the agent has it.
    A send that is not delivered puts it back."), Cancel and Hand out (the one
    primary). Radio semantics: the arrows move, Enter hands out, Escape
    closes. A send that was not delivered is a toast with the reason in the
    Git page's hand-off words; a delivered send not known to have started a
    turn gets the Git page's "check it started" warning; a worktree start
    toasts only its preparation notice; a refusal stays inline in the popover.
    The item leaves the open list while the pick is still sending, which can
    close the popover first; a refusal then comes as a toast naming the item.
  - **Tickets.** A pick's work link (origin `hand-out`) is a ticket like a
    manual send; wherever Fleet shows it (the ticket row, the pane card
    holding it, its detail) a muted line reads "From To hand out", plus
    `PR #N · checks …` once the work has a PR.
  - **Quiet.** Like a queued ticket: its own filter, section and column only
    (and a company's share on its board, see "Board tab"); no rail badge, no
    sidebar count, no toast, never in Needs you.
- **Role:** a row's ⋮ menu holds Jump, Message (M), Stash (S), Label (L),
  Role… (R), then Close pane (⌫). Role… opens an inline picker under the row:
  None, then the roles (built-in, plus the pane's custom role), the current
  one selected; a pick writes the pane's role through the same path as the
  dock roster and None clears it. A set role is plain text on the row.
- **Empty fleet:** no agents is one call to action, the Tickets way in when
  there are any, and the three newest finished tasks; open To hand out items
  are drawn under it (the list's To hand out section, open, or the board's
  column), since a pick can still start a worktree or go to a company. With
  no items it is unchanged.
- **Keys:** ↑↓ (and ←→) move through the list and open the detail, Home/End
  go to its ends, Enter jumps (Check rows open their detail), Space toggles
  the detail, Esc closes it, / searches, Shift+F10 or the Menu key opens
  the row's ⋮ menu, a opens the Approvals tab with the request waiting on
  the agent focused (it never approves); m, s, l, r, Backspace, d, p and j
  as before.
  A jump to a pane returns to the Workspaces page and hands it focus.

**Ready to review (2026-09-25; between Needs you and Running).** It lists fan-out TASKS, not panes: one row per task whose record is open
and not detached and whose every agent pane reports complete (the sidebar's
close-finished rule; idle never counts). It is a section, not a tab: Fleet is
one roving list, and a finished task belongs in the same glance as what needs
you and what is still moving. The shared selector (`selectReviewQueue`) also
feeds the sidebar's `N to review`, so the two counts cannot disagree. Row:
green check + "Finished", task title, owner workspace · branch (mono), files
changed and +/− lines from a counts-only read (nothing drawn until it lands;
"Changes unavailable" if it fails — never a partial total),
`PR #N · state` when the metadata poll has one (or "PR linked" from the task
record), "Waiting on checks" or "Checks failed: <names>" while the checks of
the PR the task's report named still run or failed (main's grade of its head;
plain meta text, no colour, and dropped once the poll sees the PR on a newer
head; the row stays listed either way) and time since the agents finished. Row click / Enter / d = Open diff
(the task diff surface); ⋮ also holds Open PR or Create PR (p), Jump to task
(j) and Close task (Backspace). Create PR and Close confirm inline with Cancel
first and focused; Close is the task close path and keeps a dirty or unpushed
task with the reason. A refusal other than an unpushed branch carries one toast
action, Close and keep folder (#2388): it closes the task, leaves its folder on
disk as it is and names where; the sidebar's Close finished tasks, the task
diff and the task cleanup list offer the same. One close or PR runs per task at a time; the row says
"Closing…" / "Creating PR…" meanwhile. The section shows under All and Complete filters and in
search (title, owner, branch); it is not drawn when empty. It is the second
rendition of a finished task (the pane rows in Needs you are the first), so it
gets no filter chip, tab count or footer badge.

### Channel task records (2026-09-22)

The Channels tab groups linked mission records before shared discussions. Use
quiet navigation rows: 13px task titles, 11px secondary context,
neutral selected surfaces and a steel selection edge. Keep original channel
identity separate from the display title.

Task details lead with a 19px title, neutral open/closed/detached state, mono
branch and a steel workspace link. Latest activity is a message excerpt, not
completion evidence. Discussion unfolds below as a flat timeline; long reports
use a native disclosure. Keep author identity and delivery outcomes available.

Reuse the MIT assistant-ui Thread composer styles already adapted in
`components/Channels/LICENSE.assistant-ui`, with a compact 12px radius
and 13px input for the 248–320px dock. Preserve the channel-specific delivery and
mention implementation. Warm send action, cool navigation, theme tokens only.
