/* wmux web frontend — read-only-by-default terminal viewer.
 *
 * Output arrives as SSE (base64-encoded PTY bytes); input (only when the
 * server was started with --allow-input) is POSTed back. The terminal renders
 * at the session's real cols/rows and is CSS-scaled to fit the phone width —
 * we never resize the shared PTY from the web (that would disturb the desktop).
 *
 * UI shell follows DESIGN.md: a custom session switcher + sheet (not a native
 * <select>), a dot-vocabulary connection chip, and explicit loading / empty /
 * error / auth states instead of a bare status string.
 */
/* global Terminal, ImageAddon, wmuxAttentionFormat, pairQuery, wmuxTouchScroll, wmuxInlineImages */ // provided by the inlined bundles
(function () {
  'use strict';
  var $ = function (s) { return document.querySelector(s); };

  // Named locally so both call sites read as one function (the source-invariant
  // test asserts they do) rather than as two paths that could drift apart.
  //
  // Tolerant of a missing block on purpose: every other inlined helper is
  // reached lazily (`pairQuery.` at pair time, `wmuxAttentionFormat.` at
  // notification time), so a block that failed to load costs only its own
  // feature. Dereferencing this one at load time instead would turn a dead
  // swipe into a dead terminal.
  var attachTouchScroll = (typeof wmuxTouchScroll !== 'undefined' && wmuxTouchScroll.attachTouchScroll)
    || function () { /* touch scrolling unavailable */ };

  // Credential storage is localStorage, NOT sessionStorage, and the reason is
  // the home screen. The manifest's start_url is "./", so launching the
  // installed app loads the page with no `?token=` in the URL — it has to find
  // the credential itself or it renders a shell that 401s on every call. iOS
  // evicts an installed PWA's sessionStorage routinely, which made that the
  // normal case rather than an edge one: add to home screen, come back later,
  // dead app. The token cannot ride start_url instead, because the manifest is
  // served unauthenticated and would hand the secret to anyone who fetches it.
  //
  // What this costs: the credential outlives the tab, on a device the operator
  // deliberately paired. That is the intended lifetime — `wmux web --stop` and
  // `--new-token` revoke it server-side, and a per-device credential can be
  // revoked on its own, which is the whole point of pairing one.
  var TOKEN_KEY = 'wmux-web-token';
  function readStoredToken() {
    try {
      var v = localStorage.getItem(TOKEN_KEY);
      if (v) return v;
      // One-time migration: a browser that paired before this change still has
      // its token in sessionStorage, and silently signing it out would look
      // like the bug this fixes.
      var legacy = sessionStorage.getItem(TOKEN_KEY);
      if (legacy) { localStorage.setItem(TOKEN_KEY, legacy); return legacy; }
    } catch (e) { /* private mode — fall through to whatever the URL carries */ }
    return '';
  }
  function storeToken(value) {
    if (!value) return;
    try { localStorage.setItem(TOKEN_KEY, value); } catch (e) { /* private mode */ }
  }

  var params = new URLSearchParams(location.search);
  var token = params.get('token') || readStoredToken() || '';
  storeToken(token);
  // Keep the token out of the visible URL / history once we have stored it.
  if (params.get('token') && window.history && history.replaceState) {
    params.delete('token');
    var rest = params.toString();
    history.replaceState(null, '', location.pathname + (rest ? '?' + rest : ''));
  }

  var connEl = $('#conn');
  var connLabel = $('#conn-label');
  var switcherEl = $('#switcher');
  var swDot = $('#sw-dot');
  var swLabel = $('#sw-label');
  var termHost = $('#term');
  var scalerEl = $('#scaler');
  var gridEl = $('#grid');
  var bannerEl = $('#banner');
  var overlayEl = $('#overlay');
  var ovTitle = $('#ov-title');
  var ovBody = $('#ov-body');
  var ovRetry = $('#ov-retry');
  var authForm = $('#ov-auth');
  var authInput = $('#ov-token');
  var sheetEl = $('#sheet');
  var sheetList = $('#sheet-list');
  var sheetCount = $('#sheet-count');
  var fleetEl = $('#fleet');
  var notifyStack = $('#notify-stack');
  var pairForm = $('#ov-pair');
  var codeInput = $('#ov-code');
  var pairErr = $('#ov-pair-err');

  function setConn(kind, label) {
    connEl.setAttribute('data-kind', kind);
    connLabel.textContent = label;
  }

  function showOverlay(kind, title, body) {
    overlayEl.setAttribute('data-show', kind);
    ovTitle.textContent = title;
    ovBody.textContent = body;
  }
  function hideOverlay() { overlayEl.removeAttribute('data-show'); }

  function b64ToBytes(b64) {
    var bin = atob(b64);
    var len = bin.length;
    var bytes = new Uint8Array(len);
    for (var i = 0; i < len; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }

  // amber-graphite terminal theme (DESIGN.md §"Terminal content owns its ANSI palette")
  var THEME = {
    background: '#151517', foreground: '#EFEEEC', cursor: '#E8A33D', cursorAccent: '#151517',
    selectionBackground: '#33333a',
    black: '#151517', red: '#E08A57', green: '#8FBF7F', yellow: '#E8A33D', blue: '#6E9BC4',
    magenta: '#9E8CFF', cyan: '#5FB6C9', white: '#EFEEEC',
    brightBlack: '#66645F', brightRed: '#E08A57', brightGreen: '#8FBF7F', brightYellow: '#E8A33D',
    brightBlue: '#6E9BC4', brightMagenta: '#9E8CFF', brightCyan: '#5FB6C9', brightWhite: '#FFFFFF'
  };

  var term = null;               // the 1-up terminal (null while split view owns the stage)
  var es = null;                 // the 1-up SSE stream
  var attnEs = null;             // the page-lifetime attention stream (/api/events)
  var tiles = [];                // split-view tiles, each with its OWN stream + terminal
  var allowInput = false;
  var currentSession = null;
  var sessions = [];
  var attn = {};                 // sessionId → true while it has an unviewed alert
  var criticalCount = 0;         // live unacknowledged critical banners (drives title)
  var BASE_TITLE = document.title;
  var reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  var fleetTimer = null;
  var isMac = /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent);
  var isWindows = /Win/.test(navigator.platform || navigator.userAgent);

  /**
   * Copy text to the clipboard. `navigator.clipboard` needs a secure context,
   * which a cleartext `--expose` page is not — fall back to the legacy
   * textarea+execCommand trick so Ctrl+C still copies there. Auto-copy on
   * selection is best-effort: the browser may refuse a non-gesture write, and
   * that failure is silent (Ctrl+C remains the reliable path).
   *
   * @param {string} text the selection (or other text) to copy.
   */
  function copyToClipboard(text) {
    if (!text) return;
    // Windows apps take CRLF from the clipboard; an LF-only paste into
    // PowerShell over Remote Desktop fails (#3616). Twin of the desktop's
    // shared/clipboardText.ts toPlatformClipboardText.
    if (isWindows) text = text.replace(/\r?\n/g, '\r\n');
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).catch(function () { legacyCopy(text); });
    } else {
      legacyCopy(text);
    }
  }

  /**
   * Legacy clipboard fallback for a non-secure context: park the text in an
   * off-screen textarea, select it, and run `document.execCommand('copy')`.
   *
   * @param {string} text the text to copy.
   */
  function legacyCopy(text) {
    // Focusing the temp textarea moves focus off the terminal; when it is
    // removed, focus lands on <body> and subsequent typing/paste goes nowhere
    // until the user clicks. Stash the owner and hand focus back when done —
    // debounced select-to-copy fires this on every settled selection on a
    // cleartext page, so the leak would be constant there.
    var owner = document.activeElement;
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '0';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); } catch (e) { /* no clipboard in this context */ }
    document.body.removeChild(ta);
    if (owner && owner.focus && owner !== document.body) { try { owner.focus(); } catch (e) { /* torn down */ } }
  }

  // Inline images (#1641). The server can switch them off
  // (`wmux web --no-inline-images`), and inlineImages.js refuses to load the
  // addon where WebAssembly cannot compile, since its decoders would throw
  // inside the parser and lose the output that follows an image.
  var inlineImagesEnabled = true;
  function loadImageAddon(t) {
    if (!t) return;
    wmuxInlineImages.sync(t, {
      enabled: inlineImagesEnabled,
      ImageAddon: typeof ImageAddon === 'object' ? ImageAddon : null,
      WebAssembly: typeof WebAssembly === 'object' ? WebAssembly : null,
      createImageBitmap: typeof createImageBitmap === 'function' ? createImageBitmap : null,
      capSixel: window.wmuxTerminalShared ? window.wmuxTerminalShared.capSixelImageSize : null
    });
  }
  // A phone stays connected across a server-side switch, so every snapshot's
  // `meta` carries the switch and it is applied to every open terminal before
  // that snapshot repaints — otherwise the first paint after a switch shows
  // the old state.
  function applyInlineImages(enabled) {
    inlineImagesEnabled = enabled;
    loadImageAddon(term);
    tiles.forEach(function (tl) { loadImageAddon(tl.term); });
  }
  // Only for a daemon whose snapshot meta predates the switch: ask
  // /api/config instead, which lands after the snapshot it was asked for.
  var inlineImagesCheck = null;
  function refreshInlineImages() {
    if (inlineImagesCheck) return;
    inlineImagesCheck = api('/api/config').then(function (r) { return r.json(); }).then(function (cfg) {
      applyInlineImages(cfg.inlineImages !== false);
    }).catch(function () { /* the next snapshot asks again */ }).then(function () { inlineImagesCheck = null; });
  }
  /** Apply the switch a snapshot `meta` carries; true when it carried one. */
  /**
   * The session's ConPTY mode from a stream meta: set on the viewer before it
   * resizes, so a taller pane adds blank rows as ConPTY does and as the
   * daemon's snapshot of the pane does.
   */
  function applyWindowsPty(t, m) {
    if (!t || !m || !m.windowsPty || typeof m.windowsPty !== 'object') return;
    t.options.windowsPty = m.windowsPty;
  }

  function inlineImagesFromMeta(m) {
    if (!m || typeof m.inlineImages !== 'boolean') return false;
    inlineImagesEnabled = m.inlineImages;
    return true;
  }

  function newTerm(cols, rows) {
    return withPromptModeReset(new Terminal({
      cols: cols || 80,
      rows: rows || 24,
      fontFamily: 'ui-monospace, SFMono-Regular, "Cascadia Code", Menlo, Consolas, "DejaVu Sans Mono", monospace',
      fontSize: fontSize,
      theme: THEME,
      cursorBlink: false,
      scrollback: 5000,
      // A wheel notch (−120) moved exactly ONE line, which is unusable for
      // reaching scrollback on any device with a wheel (#890). This is xterm's
      // own public option — a hand-rolled `wheel` listener with its own
      // deltaMode mapping would double-scroll the day xterm handles the wheel
      // differently.
      scrollSensitivity: 3,
      // Makes one swipe or notch read as motion rather than a jump, so the eye
      // can follow where the text went. NOT momentum: xterm cannot do momentum
      // structurally (xterm.js#594), and this covers the perceptual half.
      smoothScrollDuration: 90,
      disableStdin: !allowInput
    }));
  }

  /**
   * #1792: clear the mouse / focus reporting a killed TUI left armed once the
   * pane's shell prints its prompt again (OSC 133;A), so this page stops
   * typing reports into that shell. The desktop's own module
   * (src/shared/terminal/shellPromptModeReset.ts, via `wmuxTerminalShared`);
   * without the shared bundle the terminal is returned unchanged.
   */
  function withPromptModeReset(t) {
    var shared = window.wmuxTerminalShared;
    if (shared && shared.installShellPromptModeReset) shared.installShellPromptModeReset(t);
    // Keep xterm 6.1 from answering the queries 6.0 left unanswered
    // (src/shared/terminal/replyParity.ts).
    if (shared && shared.holdNewXtermReplies) shared.holdNewXtermReplies(t);
    return t;
  }

  /** The guard installed on `t` by withPromptModeReset, or null. */
  function promptModeGuard(t) {
    var shared = window.wmuxTerminalShared;
    return shared && shared.shellPromptModeResetFor ? shared.shellPromptModeResetFor(t) || null : null;
  }

  /**
   * #1794: this page reuses one terminal across panes, and a snapshot replay
   * starts the stream over. Next to every `reset()`, the guard forgets the
   * old stream too, or the new session's ConPTY `?1004h` is taken for a
   * command's arm and focus reporting is cleared at its first prompt.
   */
  function resetPromptModeGuard(t) {
    var g = promptModeGuard(t);
    if (g) g.reset();
  }

  /**
   * #1794: while a reset is owed but has not applied (it is queued behind
   * output still being parsed), the mouse / focus reports are the dead TUI's.
   */
  function dropsLeakedReport(t, d) {
    var g = promptModeGuard(t);
    return !!(g && g.dropsReport(d));
  }

  /**
   * The one-shot notice a gesture raises when it genuinely cannot act (#890).
   *
   * Reuses the existing notification stack rather than inventing a toast, and
   * follows the same shape endReplay() uses for a page-level notice: no session
   * id, so tapping it just dismisses instead of switching panes. The
   * explanation rides the `sessionName` field, which pushNotif renders as the
   * subline text — a notice that belongs to no pane has no name to put there.
   */
  function touchScrollNotice(title, sub) {
    pushNotif({ kind: 'notify', slim: false, sessionId: null, sessionName: sub, title: title, sub: '' });
  }

  // Tap the terminal to type.
  //
  // iOS only raises the soft keyboard for a focus that happens INSIDE a user
  // gesture. The programmatic term.focus() on session switch is enough on a
  // desktop browser — which is why every test passed — but on a phone it
  // raises nothing, so the pane looked read-only even with input enabled.
  // Attaching to the host (not to xterm's own helper textarea, which sits
  // offscreen and never receives the tap) puts the focus call inside the
  // gesture where iOS wants it.
  function focusFromGesture(t) {
    if (!allowInput || !t) return;
    try { t.focus(); } catch (e) { /* torn down mid-tap */ }
  }
  if (termHost) termHost.addEventListener('click', function () { focusFromGesture(term); });
  // Any click on the page (not just the terminal canvas) keeps the xterm
  // textarea focused, so browser paste (Ctrl+V) — which needs that textarea to
  // receive the paste event — still lands after touching chrome. Skip real
  // inputs so their own focus isn't stolen. Matching `tagName` misses every
  // button here, since each one wraps its label/icon in a SPAN or SVG; a
  // closest() walk past the content node is the reliable test.
  document.addEventListener('click', function (e) {
    var t = e.target;
    if (!t || typeof t.closest !== 'function') { focusFromGesture(term); return; }
    if (t.closest('button, input, textarea, select, a, label, [contenteditable]')) return;
    focusFromGesture(term);
  }, true);

  // Repaint gate: how many snapshots are currently being fed to the parser.
  //
  // xterm answers device queries ITSELF — DA1 (ESC[c), DSR/CPR (ESC[6n),
  // DECRPM — and delivers those answers through the same onData that carries
  // typing. A replayed snapshot contains whatever queries the pane's app sent,
  // so replaying one made this browser type phantom answers into a live shell.
  // The machine that owns the pane has its own terminal and is the
  // authoritative responder; a viewer must never answer.
  //
  // A count rather than a flag: xterm parses a big write in slices, so a
  // reconnect can start a second repaint while the first is still being
  // consumed, and a flag would let the first callback reopen the gate under it.
  //
  // The eventual root fix is to neutralise the QUERIES rather than filter the
  // answers — either in xterm (parser.registerCsiHandler swallowing DA/DSR/
  // DECRQM) or by having the daemon strip them from the bytes it fans out.
  // Both are bigger than this file.
  var termRepaints = 0;

  /**
   * Replay `bytes` into `t` with the gate held for as long as it parses, and
   * `tail` (terminal-side mode resets, see staleReplayTail) inside the SAME
   * gated span: the gate releases only once the tail has parsed too, so no
   * mouse report the snapshot re-armed can slip out between the two writes.
   */
  function repaint(t, bytes, inc, dec, tail) {
    t.reset();
    resetPromptModeGuard(t);
    inc();
    try {
      if (tail) {
        t.write(bytes);
        t.write(tail, dec);
      } else {
        t.write(bytes, dec);
      }
    } catch (e) {
      // write() can throw before the callback is ever queued (xterm refuses
      // past its discard watermark). Not releasing here would latch the gate
      // and silently swallow every keystroke for the rest of the page's life.
      dec();
    }
  }

  /**
   * An onData listener that forwards only what the user produced, never the
   * answers xterm gives by itself to queries in the pane output — the desktop
   * mirror's own gate (src/shared/terminal/userInputGate.ts). Without the
   * shared bundle it forwards everything, as before the gate.
   */
  function gateUserInput(t, send) {
    var shared = window.wmuxTerminalShared;
    return shared && shared.gateUserInput ? shared.gateUserInput(t, send) : send;
  }

  /**
   * Stale-replay mode reset — the desktop's own module (src/shared/terminal/
   * staleReplayModeReset.ts, published as `wmuxTerminalShared`), not a copy.
   *
   * A snapshot re-arms whatever input modes the pane's output last left on. A
   * TUI (claude) that armed any-motion mouse tracking and exited without
   * disabling it leaves ?1003h in there, and this xterm then types an SGR
   * report (`35;55;12M`) into the shell for every pointer move. `meta` is the
   * snapshot's own `meta` frame: the daemon stamps it, at the same instant it
   * reads the ring, with the SAME two gate inputs `pty.list` gives the desktop —
   * `commandRunning` (OSC 133) and `resumeAgent` (recovered this daemon boot,
   * agent not re-detected) — and the shared gate decides WHETHER to reset.
   *
   * What it resets is capped at the alive-shell set: every pane this page
   * streams has a live shell, and that shell owns ?2004. The gate's 'full'
   * (resumeAgent) would clear bracketed paste too, and resumeAgent persists
   * until the agent is re-detected, so every attach would leave a recovered
   * zsh expecting wrapped pastes that this page no longer wraps — a multi-line
   * paste then runs its first line at once. The desktop applies 'full' once at
   * recovery attach; the web never does. Written to the terminal only.
   */
  function staleReplayTail(meta) {
    var shared = window.wmuxTerminalShared;
    if (!shared || !meta) return '';
    var level = shared.staleReplayResetLevel({
      resumeAgent: meta.resumeAgent,
      commandRunning: meta.commandRunning
    });
    if (level === 'none') return '';
    return shared.STALE_REPLAY_ALIVE_SHELL_RESETS + shared.STALE_REPLAY_DISPLAY_RESETS;
  }

  /**
   * Per-session kitty-keyboard-protocol state (see keyboardProtocol.js). Each
   * pane negotiates independently — an app that pushes kitty on (codex, some
   * editors) vs one that never does (bash) — so the fold is keyed by session,
   * not global. Filled from the pane stream: snapshot resets (a re-attach
   * replays the pane's screen, negotiation included — a protocol the app turned
   * off before we attached must not survive as stale), data folds
   * incrementally.
   *
   * NOTE this fold is a *fallback*, not the primary signal: Claude Code never
   * emits a kitty push, yet understands `\x1b[13;2u` — the desktop relies on
   * that (newlineKeys.ts sends the byte unconditionally). So an agent pane
   * (session.agent) is treated as accepting CSI-u outright; the fold only
   * decides for plain shells, where a kitty push is the one safe signal (bash
   * reads `\x1b[13;2u` as ESC + `[13;2u` and a stray `;` — see #931).
   */
  var keyboardStates = {};
  function foldKeyboardState(sessionId, bytes, isSnapshot) {
    var kb = window.wmuxKeyboardProtocol;
    if (!kb) return;
    var prev = (isSnapshot || !keyboardStates[sessionId])
      ? kb.INITIAL_STATE
      : keyboardStates[sessionId];
    keyboardStates[sessionId] = kb.foldRemoteKeyboardState(prev, bytes);
  }
  /** Whether a pane understands the CSI-u Shift+Enter byte. */
  function paneAcceptsCsiU(sessionId) {
    // Claude Code (and any other detected agent) accepts CSI-u by contract —
    // it is why the desktop sends the byte unconditionally. A shell's claim is
    // decided by the kitty fold instead. Codex on Windows is the exception:
    // it negotiates win32-input-mode, and paneAcceptsWin32 wins in decideWebKey.
    var s = sessions.filter(function (x) { return x.id === sessionId; })[0];
    if (s && s.agent) return true;
    var kb = window.wmuxKeyboardProtocol;
    if (!kb) return false;
    return kb.acceptsCsiU(keyboardStates[sessionId] || kb.INITIAL_STATE);
  }

  function paneAcceptsWin32(sessionId) {
    var kb = window.wmuxKeyboardProtocol;
    if (!kb || !kb.acceptsWin32Input) return false;
    return kb.acceptsWin32Input(keyboardStates[sessionId] || kb.INITIAL_STATE);
  }

  /**
   * Copy / newline / paste / swallow key decisions for ONE terminal, plus
   * debounced select-to-copy — shared by the 1-up view (`ensureTerm`) and every
   * split tile (`makeTile`), so a browser pane behaves the same in both. Focus
   * policy stays with the caller: a tile never grabs focus, a 1-up pane does.
   *
   * @param {Terminal} term the xterm instance to wire.
   * @param {function(string): void} send sends bytes to THIS terminal's pane
   *        (a tile must not send to whichever pane is currently focused).
   * @param {function(): boolean} readOnly whether the pane is read-only NOW
   *        (newline keys and paste become no-ops; copy still works). A getter,
   *        because the grant can change while the page is open (#1844).
   * @param {function(): boolean} acceptsCsiU whether THIS pane negotiated the
   *        kitty keyboard protocol (drives the Shift+Enter byte; see
   *        keyboardProtocol.js). A tile must query ITS session's state.
   * @param {function(): boolean} [acceptsWin32] whether THIS pane negotiated
   *        win32-input-mode (`?9001h`). Wins over CSI-u for Shift+Enter.
   */
  function attachTerminalKeys(term, send, readOnly, acceptsCsiU, acceptsWin32) {
    // xterm exposes the custom key handler as a METHOD, not a constructor
    // option. Wired here so Ctrl+C-with-a-selection copies instead of SIGINT,
    // Shift+Enter / Ctrl+Enter insert a newline, and Ctrl+V / Ctrl+D fall back
    // to the browser / xterm default.
    var selectionCopyTimer = null;
    term.attachCustomKeyEventHandler(function (ev) {
      try {
        var decision = window.wmuxWebKeys.decideWebKey(ev, {
          isMac: isMac,
          hasSelection: term.hasSelection(),
          readOnly: readOnly(),
          remoteAcceptsCsiU: acceptsCsiU ? acceptsCsiU() : false,
          remoteWin32Input: acceptsWin32 ? acceptsWin32() : false
        });
        if (!decision) return true;
        // Copy: an explicit Ctrl+C must cancel any pending debounced auto-copy.
        // The user selecting then pressing Ctrl+C within the 150ms debounce
        // window would otherwise start TWO clipboard writes — the explicit one
        // now, and the timer's a moment later — and that concurrent write is
        // exactly the burst that makes Chromium reject and fall into the
        // blocking legacyCopy path (see the onSelectionChange comment below).
        // The explicit copy is authoritative; drop the timer.
        if (decision.action === 'copy') {
          if (selectionCopyTimer) {
            clearTimeout(selectionCopyTimer);
            selectionCopyTimer = null;
          }
          // preventDefault like every other acting branch: returning false
          // only stops xterm, and the browser's own copy would still fire off
          // any DOM selection, racing this write for the clipboard.
          ev.preventDefault();
          copyToClipboard(term.getSelection());
          return false;
        }
        // Newline keys (Shift+Enter / Ctrl+Enter / Ctrl+J). preventDefault is
        // required — returning false alone only stops xterm's keydown handler,
        // and the browser's own Shift+Enter default (a newline in the hidden
        // textarea) would fire xterm's `input` handler, which sends the
        // textarea content to the PTY. That appended \n after our CSI-u byte
        // makes bash submit `;2u` and report a syntax error — the exact bug
        // the desktop avoids by calling preventDefault (useTerminal.ts).
        if (decision.action === 'newline') { ev.preventDefault(); send(decision.data); return false; }
        // 'swallow': consume the key entirely. preventDefault is required so
        // the browser's own default (e.g. a bookmark dialog) does not fire on
        // top of our no-op — returning false alone only stops xterm.
        if (decision.action === 'swallow') { ev.preventDefault(); return false; }
        // 'paste': xterm must NOT process Ctrl+V (it would encode SYN and
        // swallow the browser's paste). Returning false tells xterm to step
        // aside entirely, so the browser's own paste event lands on the
        // focused xterm textarea — whose native paste listener already sends
        // it to the pane. Works on cleartext pages, no secure-context API.
        if (decision.action === 'paste') return false;
        return true;
      } catch (e) {
        console.error('[wmux-web-keys] decision failed:', e);
        return true; // never break normal keys
      }
    });
    // Select-to-copy, like a local wmux pane. xterm fires onSelectionChange
    // once per CELL during a drag — a 50-char selection is 50 events — so a
    // raw per-event copy issues a burst of concurrent writeText calls.
    // Chromium serializes clipboard writes; the stragglers reject and their
    // legacyCopy execCommand('copy') blocks synchronously on the clipboard
    // lock, freezing the page for tens of seconds (select → Ctrl+C → Ctrl+V
    // repro). Debounce to the settled selection, matching the desktop's
    // autoSelectionCopy.ts. Best-effort on a cleartext page (the browser may
    // refuse a non-gesture clipboard write) — Ctrl+C remains the reliable
    // path there.
    term.onSelectionChange(function () {
      var sel = term.getSelection();
      if (selectionCopyTimer) clearTimeout(selectionCopyTimer);
      selectionCopyTimer = setTimeout(function () {
        selectionCopyTimer = null;
        if (sel) copyToClipboard(sel);
      }, 150);
    });
  }

  function ensureTerm(cols, rows) {
    if (!term) {
      term = newTerm(cols, rows);
      term.open(termHost);
      loadImageAddon(term);
      // Swipe to reach scrollback. A phone has no wheel and no Shift+PageUp, so
      // without this the only history it can ever see is the opening snapshot.
      attachTouchScroll(term, termHost, {
        allowInput: function () { return allowInput; },
        sendKeys: sendInput,
        notify: touchScrollNotice
      });
      // Answers xterm gives to device queries in the output (DA1, cursor and
      // size reports, XTSMGRAPHICS) are the pane owner's to give; only what
      // the user typed is sent (src/shared/terminal/userInputGate.ts).
      // Wired even while read-only: the grant can arrive later (#1844), and
      // sendTo() checks it on every call.
      term.onData(gateUserInput(term, function (d) {
        if (termRepaints > 0) return; // parser reply to a replayed query
        if (dropsLeakedReport(term, d)) return;
        sendInput(d);
      }));
      attachTerminalKeys(term, sendInput, isReadOnly, function () { return paneAcceptsCsiU(currentSession); }, function () { return paneAcceptsWin32(currentSession); });
      // Auto-focus so typing and Ctrl+V work without a click first — a browser
      // only delivers the paste event to the focused xterm textarea.
      if (allowInput) term.focus();
    } else if (cols && rows) {
      term.resize(cols, rows);
    }
    rescale();
  }

  // Two viewing modes, because they are in genuine tension on a phone:
  //   fit  — squeeze the whole width in (good for glancing at a wide pane,
  //          but at 100 cols on a 390px screen the text is unreadable)
  //   zoom — render at the chosen font size 1:1 and let the stage scroll
  //          sideways (readable, and stays crisp since we do not CSS-scale)
  // Changing the font size implies zoom mode; "Fit" returns to the overview.
  var fitMode = localStorage.getItem('wmux-web-fit') !== '0';

  /** Scale one terminal into `avail` px of width (fit) or leave it 1:1 (zoom). */
  function scaleInto(scaler, t, avail) {
    if (!t || !t.element) return;
    var natural = t.element.offsetWidth || 1;
    var s = fitMode ? Math.min(1, avail / natural) : 1;
    scaler.style.transform = 'scale(' + s + ')';
    scaler.style.width = (natural * s) + 'px';
    scaler.style.height = (t.element.offsetHeight * s) + 'px';
  }

  function rescale() {
    scaleInto(scalerEl, term, document.documentElement.clientWidth - 8);
    // Split tiles fit into their OWN column, not the viewport.
    tiles.forEach(function (t) { scaleInto(t.scaler, t.term, (t.el.clientWidth || 1) - 8); });
  }

  function setFit(on) {
    fitMode = on;
    try { localStorage.setItem('wmux-web-fit', on ? '1' : '0'); } catch (e) { /* private mode */ }
    var btn = $('#kb-fit');
    if (btn) btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    rescale();
  }
  window.addEventListener('resize', function () {
    // A resize can cross the phone threshold, which forces 1-up (and back).
    applyViewMode();
    rescale();
  });
  window.addEventListener('orientationchange', function () {
    setTimeout(function () { applyViewMode(); rescale(); }, 200);
  });

  // SSE is the ONLY endpoint that carries a credential in the query string
  // (EventSource cannot set headers). Every other call uses a Bearer header.
  //
  // WHICH credential depends on how this browser authenticated. An operator
  // token rides `?token=` exactly as it always has. A per-device credential
  // never may: it is durable with no fixed end, and a query string is the one
  // place a secret is guaranteed to be written down (history, proxy logs,
  // Referer). A device uses `?ticket=` instead — a two-minute, device-bound
  // capability that only opens a stream. See ensureStreamTicket.
  function streamUrl(pathname) {
    var sep = pathname.indexOf('?') >= 0 ? '&' : '?';
    if (streamTicket) return pathname + sep + 'ticket=' + encodeURIComponent(streamTicket);
    return pathname + sep + 'token=' + encodeURIComponent(token);
  }
  function authHeaders(extra) {
    var h = { Authorization: 'Bearer ' + token };
    if (extra) for (var k in extra) if (Object.prototype.hasOwnProperty.call(extra, k)) h[k] = extra[k];
    return h;
  }

  // ── stream tickets ─────────────────────────────────────────────────────────
  var streamTicket = '';
  var streamTicketExpiresAt = 0;
  // Latched after one 403: this session authenticates with the operator token,
  // which needs no ticket. Without the latch every reconnect would re-ask.
  var ticketsUnavailable = false;
  // Renew early — a ticket that expired between building the URL and the
  // browser's retry would fail the very reconnect it exists to survive.
  var TICKET_RENEW_MARGIN_MS = 15000;

  function ticketIsFresh() {
    return !!streamTicket && Date.now() < streamTicketExpiresAt - TICKET_RENEW_MARGIN_MS;
  }

  /**
   * Resolve true once a usable ticket is held, false when this session does not
   * use them (operator token) or cannot get one. NEVER rejects: every caller's
   * next move is to open the stream regardless and let the normal error path
   * deal with it, so a failure here must not break the chain.
   */
  function ensureStreamTicket(force) {
    if (ticketsUnavailable) return Promise.resolve(false);
    if (!force && ticketIsFresh()) return Promise.resolve(true);
    return fetch('/api/stream-ticket', { method: 'POST', headers: authHeaders() }).then(function (r) {
      // 403 = the operator token, which opens streams with ?token= directly.
      if (r.status === 403) { ticketsUnavailable = true; return false; }
      if (r.status === 401) {
        return readReason(r).then(function (reason) { requireToken(true, reason); return false; });
      }
      if (r.status !== 200) return false;
      return r.json().then(function (b) {
        if (!b || !b.ticket) return false;
        streamTicket = b.ticket;
        streamTicketExpiresAt = typeof b.expiresAt === 'number' ? b.expiresAt : Date.now() + 60000;
        return true;
      });
    }, function () { return false; });
  }

  /**
   * A stream that ends CLOSED (readyState 2) got a non-200 and will NEVER retry
   * on its own. For a ticketed session that is almost always just an expired
   * ticket, so take a fresh one and rebuild the streams. The attention channel
   * comes back through its own `?since=` cursor, so #600's replay still covers
   * whatever landed while we were away.
   *
   * Rate-limited: four split tiles fail independently, and a genuinely dead
   * server must not become a tight reopen loop.
   */
  var RENEW_MS = 3000;
  var renewAt = 0;
  var renewing = false;
  function renewStreams() {
    // Operator sessions hold no ticket and their URLs never go stale — leave
    // them to EventSource's own retry, exactly as before.
    if (!streamTicket || renewing || Date.now() - renewAt < RENEW_MS) return;
    renewing = true;
    renewAt = Date.now();
    ensureStreamTicket(true).then(function (ok) {
      renewing = false;
      if (!ok) return; // credential is gone; requireToken has already taken over
      if (es) { es.close(); es = null; }
      destroyTiles();
      if (attnEs) { attnEs.close(); attnEs = null; }
      openAttentionStream();
      applyViewMode();
    }, function () { renewing = false; });
  }

  /**
   * The server's 401 `reason` ('revoked' | 'unknown'), or '' if unreadable.
   * 'unused' when its `cause` says the device ended by itself.
   */
  function readReason(r) {
    return r.json().then(function (b) {
      return b && b.cause === 'unused' ? 'unused' : (b && b.reason) || '';
    }, function () { return ''; });
  }

  function api(pathname, cache) {
    return fetch(pathname, { headers: authHeaders(), cache: cache || 'default' }).then(function (r) {
      if (r.status === 401) {
        return readReason(r).then(function (reason) {
          requireToken(true, reason);
          throw new Error('unauthorized');
        });
      }
      return r;
    });
  }

  // A stream error carries no status: EventSource exposes only `onerror`, and
  // it retries forever either way. So "the daemon is restarting" and "this
  // token has been revoked" look identical from here, and the second one would
  // sit on "reconnecting…" until someone walked to the desktop — the exact
  // failure this app exists to avoid. Probe ONE authenticated route to tell
  // them apart; api() already routes a 401 to the token/pairing screen.
  //
  // Rate-limited because four split tiles all retry independently: at most one
  // probe in flight, and at most one per AUTH_PROBE_MS across all of them.
  var AUTH_PROBE_MS = 5000;
  var authProbeAt = 0;
  var authProbing = false;
  function diagnoseStreamError() {
    if (authProbing || Date.now() - authProbeAt < AUTH_PROBE_MS) return;
    authProbing = true;
    authProbeAt = Date.now();
    // Snapshot the token the probe is actually asking about, and send it by
    // hand rather than through api(). Re-authenticating (auth form or pairing)
    // while this request is in flight would otherwise let the OLD token's 401
    // tear down the session that just came up — the verdict only applies while
    // `token` is still the one we asked with.
    var probed = token;
    var probedSeq = grantSeq;
    var done = function () { authProbing = false; };
    fetch('/api/config', { headers: { Authorization: 'Bearer ' + probed } }).then(function (r) {
      done();
      if (r.status === 401 && token === probed) {
        readReason(r).then(function (reason) {
          if (token === probed) requireToken(true, reason);
        });
      }
      // A downgrade drops this device's streams, so the answer here is often
      // the new grant (#1844).
      if (r.ok && token === probed) {
        r.json().then(function (cfg) {
          if (token === probed && grantSeq === probedSeq) applyInputGrant(cfg.allowInput === true);
        }).catch(function () { /* not JSON: leave the grant as it is */ });
      }
      // Anything else: a genuine outage, or a stale verdict about a token we
      // no longer use — the "reconnecting…" the caller set is the right answer.
    }, done);
  }

  /**
   * Show the inline auth form. `stale` marks a rejected credential vs a missing
   * one; `reason` is the server's own verdict ('revoked' | 'unused' | 'unknown').
   *
   * `revoked` earns its own copy because it is the one case with a definite
   * cause and a definite remedy: a human removed this device on purpose, and
   * no amount of retrying will help — only a new pairing code will. Guessing
   * "the server was stopped" at someone whose phone was deliberately cut off
   * is the failure #599's screen could not avoid; now the server says which.
   */
  function requireToken(stale, reason) {
    if (es) { es.close(); es = null; }
    // The ticket was minted for the credential that just got refused; it is
    // dead with it, and holding one would send the next open down the ticket
    // path instead of showing this form.
    streamTicket = '';
    streamTicketExpiresAt = 0;
    ticketsUnavailable = false;
    // The attention stream carries the same rejected token; drop it so the next
    // successful init opens a fresh one (with the stored cursor, so nothing is lost).
    if (attnEs) { attnEs.close(); attnEs = null; }
    // Split tiles hold their OWN streams carrying the stale token; left alive,
    // buildGrid() would happily reuse the dead tiles after re-auth. Tear the
    // grid down so the next successful init starts clean.
    destroyTiles();
    gridEl.setAttribute('hidden', '');
    gridEl.removeAttribute('data-mode');
    scalerEl.style.display = '';
    sessions = [];
    currentSession = null;
    switcherEl.disabled = true;
    updateSwitcher(null);
    setConn('error', 'no access');
    showOverlay(
      'auth',
      reason === 'revoked' ? 'This device was removed' : reason === 'unused' ? 'Access ended' : stale ? 'Access token rejected' : 'Access token required',
      reason === 'revoked'
        ? 'The operator revoked this device from the wmux desktop. Ask them for a new pairing code to connect again.'
        : reason === 'unused'
          ? 'This device was not used for 90 days, so its access ended. Pair it again with a new code from the wmux desktop.'
        : stale
          ? 'The stored token is no longer valid — the server was stopped, or a new token was issued. A pairing code is the quickest way back in.'
          : 'Paste the token printed by wmux web, or open the full URL that includes it.'
    );
    if (authInput) { authInput.value = ''; setTimeout(function () { authInput.focus(); }, 50); }
  }

  // One in-flight input POST per session at a time. xterm's onData fires per
  // chunk, and parallel fetches carry no ordering guarantee — fast typing or a
  // paste split across requests could reach the PTY out of order. Each link in
  // the chain resolves and is replaced, so the chain never grows.
  var inputChain = {};
  function sendTo(sessionId, data) {
    if (!allowInput || !sessionId) return;
    var prev = inputChain[sessionId] || Promise.resolve();
    inputChain[sessionId] = prev.then(function () {
      return fetch('/api/input?session=' + encodeURIComponent(sessionId), {
        method: 'POST',
        body: data,
        headers: authHeaders({ 'Content-Type': 'application/octet-stream' }),
        keepalive: true
      }).then(function (r) {
        // fetch RESOLVES on 401 and 403, so a .catch() alone sees neither.
        // Without this, a stale token or a read-only server made typing do
        // nothing at all and say nothing at all — the keyboard came up, the
        // characters went nowhere, and the page looked broken rather than
        // locked. Dogfooding on a phone is where that showed up.
        if (r.status === 401) {
          return readReason(r).then(function (reason) { requireToken(true, reason); });
        }
        if (r.status === 403) {
          applyInputGrant(false);   // stop firing at a door the server has shut
          setConn('error', 'read-only');
          return;
        }
      }).catch(function () { /* genuinely transient — the stream reconnect reports it */ });
    });
  }

  /** Key bar / single-view input always targets the pane you are focused on. */
  function sendInput(data) { sendTo(currentSession, data); }

  // ── touch key bar ────────────────────────────────────────────────────────
  // A phone keyboard cannot produce Esc, Tab, Ctrl-anything or arrows, which is
  // most of what steering a TUI agent needs. Modifiers follow the convention
  // mobile terminals settled on: one tap arms for the next key, a double tap
  // locks until tapped again.
  var KEYS = [
    { label: 'Esc', seq: '\x1b' },
    { label: 'Tab', seq: '\t' },
    { label: 'Ctrl', mod: 'ctrl' },
    { label: 'Alt', mod: 'alt' },
    { label: '↑', seq: '\x1b[A' },
    { label: '↓', seq: '\x1b[B' },
    { label: '←', seq: '\x1b[D' },
    { label: '→', seq: '\x1b[C' },
    { label: '|', ch: '|' },
    { label: '/', ch: '/' },
    { label: '~', ch: '~' },
    { label: '-', ch: '-' },
    { label: '_', ch: '_' },
    { label: 'Home', seq: '\x1b[H' },
    { label: 'End', seq: '\x1b[F' },
    { label: 'PgUp', seq: '\x1b[5~' },
    { label: 'PgDn', seq: '\x1b[6~' }
  ];

  // Agent-steering shortcuts. These are the keystrokes you actually need when
  // a coding agent is waiting on you and all you have is a phone.
  var AGENT_CMDS = [
    { label: 'Shift+Tab', seq: '\x1b[Z' },
    { label: 'Ctrl+C', seq: '\x03' },
    { label: 'Enter', seq: '\r' },
    { label: 'yes', seq: 'yes\r' },
    { label: 'continue', seq: 'continue\r' },
    { label: '/compact', seq: '/compact\r' },
    { label: '/clear', seq: '/clear\r' },
    { label: '/resume', seq: '/resume\r' }
  ];

  var keybarEl = $('#keybar');
  var kbKeysEl = $('#kb-keys');
  var kbAgentBtn = $('#kb-agent');
  var kbAgentRow = $('#kb-agent-row');
  var mods = { ctrl: 0, alt: 0 };   // 0 = off, 1 = armed, 2 = locked
  var lastModTap = { ctrl: 0, alt: 0 };
  var modButtons = {};

  function renderMods() {
    Object.keys(modButtons).forEach(function (name) {
      var btn = modButtons[name];
      if (mods[name] === 2) { btn.setAttribute('data-locked', '1'); btn.removeAttribute('data-armed'); }
      else if (mods[name] === 1) { btn.setAttribute('data-armed', '1'); btn.removeAttribute('data-locked'); }
      else { btn.removeAttribute('data-armed'); btn.removeAttribute('data-locked'); }
    });
  }

  function tapMod(name) {
    var now = Date.now();
    var isDouble = now - lastModTap[name] < 400;
    lastModTap[name] = now;
    if (isDouble) mods[name] = mods[name] === 2 ? 0 : 2;
    else mods[name] = mods[name] === 0 ? 1 : 0;
    renderMods();
  }

  /** Apply armed/locked modifiers to a plain character, then clear armed ones. */
  function withMods(ch) {
    var out = ch;
    if (mods.ctrl) {
      var code = ch.toUpperCase().charCodeAt(0);
      // Ctrl maps @A-Z[\]^_ onto 0x00-0x1f; anything else passes through.
      if (code >= 64 && code <= 95) out = String.fromCharCode(code & 0x1f);
      else if (ch === ' ') out = '\x00';
    }
    if (mods.alt) out = '\x1b' + out;
    return out;
  }
  function clearArmed() {
    var changed = false;
    ['ctrl', 'alt'].forEach(function (n) { if (mods[n] === 1) { mods[n] = 0; changed = true; } });
    if (changed) renderMods();
  }

  function pressKey(def) {
    if (def.mod) { tapMod(def.mod); return; }
    // Escape sequences are sent verbatim; only plain characters take modifiers.
    var payload = def.ch ? withMods(def.ch) : def.seq;
    sendInput(payload);
    clearArmed();
    if (navigator.vibrate) navigator.vibrate(8);
  }

  function buildKeybar() {
    kbKeysEl.innerHTML = '';
    modButtons = {};
    KEYS.forEach(function (def) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'kb-key';
      b.textContent = def.label;
      if (def.mod) modButtons[def.mod] = b;
      // pointerdown keeps the terminal from losing focus and feels instant.
      b.addEventListener('pointerdown', function (e) { e.preventDefault(); pressKey(def); });
      kbKeysEl.appendChild(b);
    });

    kbAgentRow.innerHTML = '';
    AGENT_CMDS.forEach(function (def) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'kb-cmd';
      b.textContent = def.label;
      b.addEventListener('pointerdown', function (e) {
        e.preventDefault();
        sendInput(def.seq);
        if (navigator.vibrate) navigator.vibrate(8);
      });
      kbAgentRow.appendChild(b);
    });
  }

  // Registered ONCE, not inside buildKeybar(): buildKeybar runs on every
  // successful init() (Retry, re-auth after a token rotation), and stacking a
  // second toggle handler on this persistent button would open-and-close the
  // agent row in the same tap.
  kbAgentBtn.addEventListener('click', function () {
    var open = kbAgentRow.hasAttribute('hidden');
    if (open) kbAgentRow.removeAttribute('hidden'); else kbAgentRow.setAttribute('hidden', '');
    kbAgentBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
    rescale();
  });

  // ── font size ────────────────────────────────────────────────────────────
  var MIN_FONT = 8, MAX_FONT = 22;
  var fontSize = Number(localStorage.getItem('wmux-web-font')) || 13;
  if (!(fontSize >= MIN_FONT && fontSize <= MAX_FONT)) fontSize = 13;

  function applyFont(next) {
    fontSize = Math.max(MIN_FONT, Math.min(MAX_FONT, next));
    try { localStorage.setItem('wmux-web-font', String(fontSize)); } catch (e) { /* private mode */ }
    if (term) term.options.fontSize = fontSize;
    tiles.forEach(function (t) { if (t.term) t.term.options.fontSize = fontSize; });
    // Resizing the font under fit-to-width is a no-op (the scale just absorbs
    // it), so asking for a size change means leaving fit mode.
    setFit(false);
  }
  Array.prototype.forEach.call(document.querySelectorAll('.kb-zoom[data-zoom]'), function (btn) {
    btn.addEventListener('click', function () { applyFont(fontSize + Number(btn.getAttribute('data-zoom'))); });
  });
  $('#kb-fit').addEventListener('click', function () { setFit(!fitMode); });

  function shortenCwd(cwd) {
    if (!cwd) return 'unknown';
    var parts = cwd.split(/[\\/]/).filter(Boolean);
    return parts.slice(-2).join('/');
  }

  // ── session labels ────────────────────────────────────────────────────────
  // `s.workspace` is the workspace a pane belongs to, resolved daemon-side from
  // the identity the desktop app stamps into the pane env at spawn.
  //
  // HONEST LIMITATION: that stamp is a SNAPSHOT. Panes started before this
  // feature existed carry no workspace at all (the field is simply absent, and
  // we label by cwd exactly as before — we never invent a workspace), and a
  // workspace RENAMED after a pane spawned keeps showing the name it had then.
  // What to CALL a pane, in one place so it can never be named two different
  // things depending on where you look (switcher, fleet chip, sheet row, split
  // tile). Precedence:
  //   agent — the thing you are supervising, when one was detected;
  //   shell — the short program name the daemon recorded for the pane (`pwsh`),
  //           which is what an agent-less pane actually is;
  //   cwd tail — last resort only, and only when there is no workspace either.
  //           Before `shell` existed this was the fallback for every agent-less
  //           pane, so the row read "Users/rizz" directly above the full
  //           "C:\Users\rizz" — the same string twice, and every plain shell
  //           pane looked identical to every other.
  // `kind` travels with the name so the renderer can voice a shell more quietly
  // than an agent without re-deriving the precedence.
  function labelFor(s) {
    var ws = s.workspace || '';
    var cwd = shortenCwd(s.cwd);
    var name = '';
    var kind = '';
    if (s.agent) { name = s.agent; kind = 'agent'; }
    else if (s.shell) { name = s.shell; kind = 'shell'; }
    else if (!ws) { name = cwd; kind = 'cwd'; }
    return { ws: ws, name: name, kind: kind, cwd: cwd };
  }

  /** Flat one-line form ("Workspace 1 · claude") for notification bodies. */
  function sessionName(s) {
    var l = labelFor(s);
    if (l.ws && l.name) return l.ws + ' · ' + l.name;
    return l.ws || l.name || shortenCwd(s.cwd);
  }

  function sepEl() {
    var el = document.createElement('span');
    el.className = 'lbl-sep';
    el.textContent = '·';
    return el;
  }

  /**
   * Append `Workspace 1 · claude` into `host`, using the given class names.
   * A shell name additionally carries `lbl-shell`, which voices it a step
   * quieter than an agent — same slot, but a shell is only the program the pane
   * is running, not something you are supervising.
   */
  function appendLabel(host, l, wsClass, nameClass) {
    if (l.ws) {
      var w = document.createElement('span');
      w.className = wsClass;
      w.textContent = l.ws;
      host.appendChild(w);
      if (l.name) host.appendChild(sepEl());
    }
    if (l.name) {
      var a = document.createElement('span');
      a.className = l.kind === 'shell' ? nameClass + ' lbl-shell' : nameClass;
      a.textContent = l.name;
      host.appendChild(a);
    }
  }

  function updateSwitcher(s) {
    if (!s) {
      swLabel.textContent = 'No pane selected';
      swDot.removeAttribute('data-state');
      return;
    }
    var l = labelFor(s);
    swLabel.innerHTML = '';
    appendLabel(swLabel, l, 'sw-ws', 'sw-agent');
    // The switcher is the narrowest label on the page. Once a workspace is in
    // it, the cwd is dropped here — "Workspace 1 · claude" fits a phone bar,
    // "Workspace 1 · claude wmux/src" ellipsizes mid-word. The sheet row and the
    // split-view tile headers still carry the path. The `kind` guard covers the
    // pane whose headline IS its cwd tail (never print the path twice).
    if (!l.ws && l.cwd && l.name && l.kind !== 'cwd') {
      var c = document.createElement('span');
      c.className = 'sw-cwd';
      c.textContent = ' ' + l.cwd;
      swLabel.appendChild(c);
    }
    swDot.style.background = s.state === 'running' ? 'var(--amber)' : 'var(--success)';
  }

  // ── session sheet ────────────────────────────────────────────────────────
  function openSheet() {
    if (!sessions.length) return;
    sheetEl.setAttribute('data-open', '');
    switcherEl.setAttribute('aria-expanded', 'true');
  }
  function closeSheet() {
    sheetEl.removeAttribute('data-open');
    switcherEl.setAttribute('aria-expanded', 'false');
  }
  switcherEl.addEventListener('click', function () {
    if (sheetEl.hasAttribute('data-open')) closeSheet(); else openSheet();
  });
  $('#sheet-backdrop').addEventListener('click', closeSheet);
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && sheetEl.hasAttribute('data-open')) closeSheet();
  });

  /**
   * Bucket the fleet by workspace WITHOUT reordering it. Groups appear in the
   * order their first pane appears in the fleet list, and panes keep their fleet
   * order inside a group, so the sheet and the fleet strip always agree.
   *
   * Panes the daemon reports no workspace for (they spawned before wmux stamped
   * the name into the pane env) collect in a final bucket. It is labelled for
   * what it is — unknown — never given an invented workspace name.
   */
  function groupSessions(list) {
    var groups = [];
    var byName = {};
    list.forEach(function (s) {
      var name = s.workspace || '';
      if (!Object.prototype.hasOwnProperty.call(byName, name)) {
        byName[name] = { name: name, sessions: [] };
        groups.push(byName[name]);
      }
      byName[name].sessions.push(s);
    });
    var named = groups.filter(function (g) { return g.name !== ''; });
    var unknown = groups.filter(function (g) { return g.name === ''; });
    return named.concat(unknown);
  }

  function groupHeader(g) {
    var li = document.createElement('li');
    li.className = 'sess-group';
    var name = document.createElement('span');
    name.className = 'sess-group-name';
    if (g.name) {
      name.textContent = g.name;
    } else {
      name.textContent = 'workspace unknown';
      li.title = 'These panes started before wmux recorded workspace names, so their workspace cannot be resolved.';
    }
    var count = document.createElement('span');
    count.className = 'sess-group-count';
    count.textContent = String(g.sessions.length);
    li.appendChild(name);
    li.appendChild(count);
    return li;
  }

  /**
   * A sheet row's label. Under a NAMED group header the workspace is already on
   * screen, so the row drops the prefix and leads with the pane's own name
   * (agent → shell → cwd tail, see labelFor).
   */
  function rowLabel(s, underNamedGroup) {
    var l = labelFor(s);
    if (!underNamedGroup) return l;
    // Drop the workspace prefix, but never leave the row without a headline:
    // a pane with neither agent nor shell falls back to its cwd tail here.
    if (l.name) return { ws: '', name: l.name, kind: l.kind, cwd: l.cwd };
    return { ws: '', name: l.cwd, kind: 'cwd', cwd: l.cwd };
  }

  function sessionRow(s, underNamedGroup) {
    var li = document.createElement('li');
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'sess';
    if (s.id === currentSession) btn.setAttribute('aria-current', 'true');

    var dot = document.createElement('span');
    dot.className = 'sess-dot';
    dot.setAttribute('data-state', s.state === 'running' ? 'running' : 'idle');

    var main = document.createElement('span');
    main.className = 'sess-main';
    var title = document.createElement('span');
    title.className = 'sess-title';
    appendLabel(title, rowLabel(s, underNamedGroup), 'sess-ws', 'sess-agent');
    var state = document.createElement('span');
    state.className = 'sess-state';
    state.textContent = s.state || '';
    title.appendChild(state);
    var cwd = document.createElement('span');
    cwd.className = 'sess-cwd';
    cwd.textContent = s.cwd || '';
    main.appendChild(title);
    main.appendChild(cwd);

    btn.appendChild(dot);
    btn.appendChild(main);
    btn.addEventListener('click', function () {
      closeSheet();
      // selectSession, NOT connect: in a split this focuses the pane's tile
      // instead of tearing the grid down.
      if (s.id !== currentSession) selectSession(s.id);
    });
    li.appendChild(btn);
    return li;
  }

  function renderSheet() {
    sheetList.innerHTML = '';
    sheetCount.textContent = sessions.length ? String(sessions.length) : '';
    if (!sessions.length) {
      var li = document.createElement('li');
      li.className = 'sess-empty';
      li.textContent = 'No live panes.';
      sheetList.appendChild(li);
      return;
    }
    var groups = groupSessions(sessions);
    // One group, and it is the unknown bucket: nothing has a workspace name yet
    // (every pane predates the stamp). A single "workspace unknown" header over
    // the whole list would be dead chrome, so render flat — the pre-grouping
    // shape, unchanged.
    var grouped = !(groups.length === 1 && groups[0].name === '');
    if (grouped) sheetList.setAttribute('data-grouped', '');
    else sheetList.removeAttribute('data-grouped');
    groups.forEach(function (g) {
      if (grouped) sheetList.appendChild(groupHeader(g));
      g.sessions.forEach(function (s) {
        sheetList.appendChild(sessionRow(s, grouped && g.name !== ''));
      });
    });
  }

  // ── fleet strip ──────────────────────────────────────────────────────────
  // A glanceable row of every pane. Text-first chips, boxless until active;
  // the current pane gets a steel underline ("where you are"). Hidden entirely
  // below 2 sessions (dead chrome rule).
  function renderFleet() {
    if (!fleetEl) return;
    if (sessions.length < 2) {
      fleetEl.setAttribute('hidden', '');
      fleetEl.innerHTML = '';
      return;
    }
    fleetEl.removeAttribute('hidden');
    fleetEl.innerHTML = '';
    sessions.forEach(function (s) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'fleet-chip';
      if (s.id === currentSession) btn.setAttribute('aria-current', 'true');
      if (attn[s.id]) btn.setAttribute('data-attn', '1');

      var dot = document.createElement('span');
      dot.className = 'fleet-dot';
      // amber = running, green = idle, gray = anything else.
      if (s.state === 'running' || s.state === 'idle') dot.setAttribute('data-state', s.state);

      var alert = document.createElement('span');
      alert.className = 'fleet-alert';
      alert.setAttribute('aria-hidden', 'true');

      btn.appendChild(dot);
      appendLabel(btn, labelFor(s), 'fleet-ws', 'fleet-name');
      btn.appendChild(alert);
      btn.addEventListener('click', function () { if (s.id !== currentSession) selectSession(s.id); });
      fleetEl.appendChild(btn);
    });
  }

  // Poll the session list on a slow cadence and re-render the fleet strip +
  // sheet WITHOUT disturbing the active output stream.
  function refreshSessions() {
    api('/api/sessions').then(function (r) { return r.json(); }).then(function (data) {
      sessions = data.sessions || [];
      renderSheet();
      renderFleet();
      var cur = sessions.filter(function (x) { return x.id === currentSession; })[0];
      if (cur) {
        updateSwitcher(cur);
      } else if (sessions.length) {
        // The watched pane closed between polls. Fall over to the first live
        // pane (same choice as the initial load) instead of staying pinned to
        // a dead stream applyViewMode() would never replace.
        currentSession = sessions[0].id;
        if (es) { es.close(); es = null; }
        updateSwitcher(sessions[0]);
        renderSheet();
        renderFleet();
      }
      // Keep a split in sync with the fleet: refresh tile headers, and rebuild
      // only if the set of panes it should show actually changed (a pane died,
      // a new one appeared). applyViewMode is a no-op otherwise, so the 30s
      // poll never disturbs a live stream.
      applyViewMode();
    }).catch(function () { /* transient; next tick retries */ });
  }
  function startFleetPolling() {
    if (fleetTimer) return;
    fleetTimer = setInterval(refreshSessions, 30000);
  }

  // ── in-app notifications ───────────────────────────────────────────────────
  // Fleet-wide attention events (approval requests, agent notifications) arrive
  // on the SSE stream regardless of which pane it watches. Surface them as a
  // banner and mark the pane's chip until viewed.
  function setTitleForCriticals() {
    document.title = criticalCount > 0 ? '● ' + BASE_TITLE : BASE_TITLE;
  }

  // Attention events are delivered twice on purpose (the pane stream keeps the
  // old tee for one release, /api/events is the durable channel), and the
  // durable channel replays on every reconnect — so the same event can arrive
  // several times. `epoch:id` is the identity that makes that safe. The seen set
  // is bounded by a FIFO of its own keys: an unbounded one is a slow leak on a
  // phone that stays open for days.
  var SEEN_CAP = 200;
  var seenAttention = {};
  var seenOrder = [];
  var CURSOR_KEY = 'wmux-web-attn-cursor';
  var lastAttentionCursor = '';
  try { lastAttentionCursor = sessionStorage.getItem(CURSOR_KEY) || ''; } catch (e) { /* private mode */ }

  function markSeen(key) {
    seenAttention[key] = true;
    seenOrder.push(key);
    while (seenOrder.length > SEEN_CAP) delete seenAttention[seenOrder.shift()];
  }
  function rememberCursor(key) {
    lastAttentionCursor = key;
    // EventSource's own Last-Event-ID covers reconnects within this page; the
    // stored cursor is what survives a RELOAD (it goes out as ?since=).
    try { sessionStorage.setItem(CURSOR_KEY, key); } catch (e) { /* private mode */ }
  }

  // A `reset` frame means the server could not place our cursor (fresh client,
  // or the daemon restarted), so what follows is a full window rather than
  // "what you missed". Rendering a banner per event would bury the screen in
  // alerts the user may have already dealt with, so replayed events only light
  // up their fleet chips and collapse into one summary line.
  var replaying = false;
  var replayCount = 0;
  var replayTimer = null;
  // The last id the server had when it told us to resync. Once we have replayed
  // up to it the backlog is provably over, so the very next event is LIVE.
  var replayUntilId = 0;

  function endReplay() {
    if (replayTimer) clearTimeout(replayTimer);
    replayTimer = null;
    replayUntilId = 0;
    replaying = false;
    if (replayCount > 0) {
      pushNotif({
        kind: 'notify',
        slim: false,
        sessionId: null,
        sessionName: 'Tap a highlighted pane to catch up.',
        title: replayCount + ' event' + (replayCount === 1 ? '' : 's') + ' while you were away',
        sub: ''
      });
    }
    replayCount = 0;
  }
  function beginReplay(headId) {
    replaying = true;
    replayCount = 0;
    replayUntilId = typeof headId === 'number' && headId > 0 ? headId : 0;
    armReplayEnd();
  }
  // Fallback for a server that sent no headId: the backlog can span several
  // network chunks, so its end is not an event we are told about — it is a
  // short quiet period after the last one. With a headId we close the window
  // exactly, so a live event arriving inside 200ms keeps its banner.
  function armReplayEnd() {
    if (replayTimer) clearTimeout(replayTimer);
    replayTimer = setTimeout(endReplay, 200);
  }

  function handleAttention(kind, raw) {
    var data;
    try { data = JSON.parse(raw); } catch (e) { return; }
    if (!data || !data.sessionId) return;

    // Events with no id come from a server that predates the attention log —
    // there is nothing to dedup on, so they pass straight through (back-compat).
    if (data.epoch && typeof data.id === 'number') {
      var key = data.epoch + ':' + data.id;
      if (seenAttention[key]) return;
      markSeen(key);
      rememberCursor(key);
    }

    var sid = data.sessionId;
    var s = sessions.filter(function (x) { return x.id === sid; })[0];
    var name = s ? sessionName(s) : sid;

    var f = wmuxAttentionFormat.formatAttention(kind, data);
    var title = f.title;
    var sub = f.sub;

    if (replaying) {
      if (sid !== currentSession) { attn[sid] = true; renderFleet(); }
      replayCount += 1;
      if (replayUntilId && typeof data.id === 'number' && data.id >= replayUntilId) {
        // That was the last event the backlog could contain — close the window
        // now so the next one is treated as live (banner + vibration intact).
        endReplay();
      } else {
        armReplayEnd();
      }
      return;
    }

    // Mark the chip unless it is the pane already in view.
    if (sid !== currentSession) { attn[sid] = true; renderFleet(); }
    if (kind === 'critical' && navigator.vibrate) navigator.vibrate([30, 40, 30]);

    pushNotif({
      kind: kind === 'critical' ? 'critical' : 'notify',
      slim: sid === currentSession,
      sessionId: sid,
      sessionName: name,
      title: title,
      sub: sub
    });
  }

  function pushNotif(n) {
    if (!notifyStack) return;
    var el = document.createElement('div');
    el.className = 'notif';
    el.setAttribute('data-kind', n.kind);
    if (n.slim) el.setAttribute('data-slim', '1');
    if (reduceMotion) el.style.animation = 'none';

    var body = document.createElement('div');
    body.className = 'notif-body';
    var t = document.createElement('div');
    t.className = 'notif-title';
    t.textContent = n.title;
    var sub = document.createElement('div');
    sub.className = 'notif-sub';
    var sess = document.createElement('span');
    sess.className = 'notif-sess';
    sess.textContent = n.sessionName;
    sub.appendChild(sess);
    if (n.sub) { sub.appendChild(document.createTextNode(' · ' + n.sub)); }
    body.appendChild(t);
    body.appendChild(sub);

    var x = document.createElement('button');
    x.type = 'button';
    x.className = 'notif-x';
    x.setAttribute('aria-label', 'Dismiss');
    x.innerHTML = '&times;';

    var isCritical = n.kind === 'critical';
    var acked = false;
    function ack() {
      if (acked) return;
      acked = true;
      if (timer) clearTimeout(timer);
      if (isCritical) { criticalCount = Math.max(0, criticalCount - 1); setTitleForCriticals(); }
      if (el.parentNode) el.parentNode.removeChild(el);
    }

    x.addEventListener('click', function (e) { e.stopPropagation(); ack(); });
    el.addEventListener('click', function () {
      var sid = n.sessionId;
      ack();
      if (sid && sid !== currentSession) selectSession(sid);
    });

    el.appendChild(body);
    el.appendChild(x);
    notifyStack.appendChild(el);

    if (isCritical) { criticalCount += 1; setTitleForCriticals(); }
    var timer = setTimeout(ack, 12000);
  }

  // ── stream ───────────────────────────────────────────────────────────────
  // ONE subscription implementation, used by the single-pane view and by every
  // split tile, so stream lifecycle (framing, the fleet-wide attention tee,
  // teardown) can never drift between the two. The caller owns what it returns
  // and MUST close() it.
  //
  // `sink.attention` must be true for EXACTLY ONE open stream: the daemon
  // broadcasts critical/notify to every connected client, so binding it on all
  // four tiles would show four copies of the same alert.
  var STREAM_REOPEN_MS = 1000;
  function openStream(sessionId, sink) {
    var src = null;
    var retry = null;
    // Compressed frames (src/shared/terminal/paneStreamFrames.ts) where this
    // browser can inflate them. Inflating is asynchronous, so every pane event
    // goes through `order`; frames of a stream closed meanwhile are dropped.
    function open(compressed) {
      var shared = window.wmuxTerminalShared;
      var order = compressed && shared && shared.canInflateFrames && shared.canInflateFrames()
        ? shared.createFrameOrder(unreadable)
        : null;
      var stream = new EventSource(streamUrl('/api/stream?session=' + encodeURIComponent(sessionId) + (order ? shared.PANE_STREAM_COMPRESS_QUERY : '')));
      src = stream;
      // A frame that could not be read leaves a hole in the screen: start over
      // from a fresh snapshot, uncompressed so that it cannot happen again.
      function unreadable(err) {
        if (stream.readyState === 2) return;
        console.error('[wmux] pane stream frame', err);
        stream.close();
        if (sink.error) sink.error();
        retry = setTimeout(function () { open(false); }, STREAM_REOPEN_MS);
      }
      function inOrder(handle) {
        var live = function () { if (stream.readyState !== 2) handle(); };
        if (order) order.run(live); else handle();
      }
      function onBytes(event, take) {
        stream.addEventListener(event, function (e) { inOrder(function () { take(b64ToBytes(e.data)); }); });
        if (order) {
          stream.addEventListener('z' + event, function (e) {
            order.inflate(b64ToBytes(e.data), function (bytes) { if (stream.readyState !== 2) take(bytes); });
          });
        }
      }
      stream.addEventListener('meta', function (e) {
        var m;
        try { m = JSON.parse(e.data); } catch (err) { return; }
        inOrder(function () { if (sink.meta) sink.meta(m); });
      });
      onBytes('snapshot', function (bytes) { if (sink.snapshot) sink.snapshot(bytes); });
      onBytes('data', function (bytes) { if (sink.data) sink.data(bytes); });
      stream.addEventListener('exit', function () { inOrder(function () { if (sink.exit) sink.exit(); }); });
      if (sink.attention) {
        stream.addEventListener('critical', function (e) { handleAttention('critical', e.data); });
        stream.addEventListener('notify', function (e) { handleAttention('notify', e.data); });
      }
      stream.onopen = function () { if (sink.open) sink.open(); };
      stream.onerror = function () {
        if (sink.error) sink.error();
        // CLOSED means a non-200 and no further retry of its own — for a ticketed
        // session, usually an expired ticket. renewStreams is a no-op otherwise.
        if (stream.readyState === 2) renewStreams();
      };
    }
    open(true);
    return { close: function () { clearTimeout(retry); src.close(); } };
  }

  /**
   * The durable attention channel — ONE per page, for the page's whole life.
   *
   * Pane streams come and go with every tap, and attention events that landed
   * while none was open used to be gone for good (#598). This stream is opened
   * once (after the first session list, so a replayed event can resolve a pane
   * name), never re-opened on a pane switch, and carries ids: the browser
   * resends the last one as Last-Event-ID on its automatic retry, so a phone
   * that lost signal resumes exactly where it stopped. `?since=` covers the
   * other case — a full page reload, where the browser has no id to resend.
   */
  function openAttentionStream() {
    if (attnEs) return;
    var path = '/api/events';
    if (lastAttentionCursor) path += '?since=' + encodeURIComponent(lastAttentionCursor);
    attnEs = new EventSource(streamUrl(path));
    attnEs.addEventListener('reset', function (e) {
      var head = 0;
      try { head = JSON.parse(e.data).headId; } catch (err) { head = 0; }
      beginReplay(typeof head === 'number' ? head : 0);
    });
    attnEs.addEventListener('critical', function (e) { handleAttention('critical', e.data); });
    attnEs.addEventListener('notify', function (e) { handleAttention('notify', e.data); });
    // Left to EventSource's own retry, which resends Last-Event-ID for us.
    // MERGE FOLLOW-UP: #596 adds a 401 probe (diagnoseStreamError) for a stream
    // that fails because the token rotated; this stream should use it too once
    // both branches are on main.
    attnEs.onerror = function () {
      // readyState CONNECTING (0) means the browser is retrying by itself and
      // will resend Last-Event-ID — leave it alone. CLOSED (2) means it gave up
      // (a non-200, e.g. a 401 after the token rotated) and will NEVER retry;
      // the handle must be released or the `if (attnEs) return` guard above
      // blocks every future open and the channel is dead for the page's life.
      if (attnEs && attnEs.readyState === 2) {
        attnEs.close();
        attnEs = null;
        // A ticketed session can recover this itself: take a fresh ticket and
        // reopen, and `lastAttentionCursor` replays whatever was missed.
        renewStreams();
      }
    };
  }

  function connect(sessionId) {
    if (es) { es.close(); es = null; }
    currentSession = sessionId;
    if (attn[sessionId]) { delete attn[sessionId]; }
    if (term) { term.reset(); resetPromptModeGuard(term); }
    var s = sessions.filter(function (x) { return x.id === sessionId; })[0];
    updateSwitcher(s);
    renderSheet();
    renderFleet();
    setConn('connecting', 'connecting…');
    showOverlay('loading', 'Attaching to pane', 'Loading scrollback and live output.');

    // The `meta` that precedes each snapshot (a mid-stream resize meta has no
    // snapshot behind it, so it must not replace this).
    var snapMeta = null;
    es = openStream(sessionId, {
      attention: true,
      meta: function (m) {
        if (!m.resize) snapMeta = m;
        var carried = !m.resize && inlineImagesFromMeta(m);
        applyWindowsPty(term, m);
        ensureTerm(m.cols, m.rows);
        applyWindowsPty(term, m);
        if (carried) applyInlineImages(inlineImagesEnabled);
      },
      snapshot: function (bytes) {
        if (!snapMeta || typeof snapMeta.inlineImages !== 'boolean') refreshInlineImages();
        // Snapshot replays the pane's screen, kitty negotiation included —
        // reset before folding so a protocol the app turned off earlier does
        // not survive as stale.
        foldKeyboardState(sessionId, bytes, true);
        if (term) {
          repaint(term, bytes,
            function () { termRepaints += 1; },
            function () { termRepaints = Math.max(0, termRepaints - 1); },
            staleReplayTail(snapMeta));
        }
        hideOverlay();
        setConn('live', 'live');
        // The pane is now visible and interactive — focus it so typing / paste
        // need no click (a browser only delivers paste to the focused xterm).
        if (allowInput && term) term.focus();
      },
      data: function (bytes) {
        foldKeyboardState(sessionId, bytes, false);
        if (term) term.write(bytes);
      },
      exit: function () { setConn('ended', 'ended'); },
      open: function () { setConn('live', 'live'); },
      error: function () { setConn('reconnect', 'reconnecting…'); diagnoseStreamError(); }
    });
  }

  // ── split view (1 / 2 / 4 panes) ─────────────────────────────────────────
  // Below this viewport width a split is not offered at all: two 80-column
  // terminals side by side on a 390px phone are a smear at every font size the
  // zoom control can reach, so the buttons are hidden (CSS) AND the stored
  // preference is force-collapsed to 1-up (here) — a narrow window must never
  // be able to land in a layout the user cannot read.
  var SPLIT_MIN_WIDTH = 700;
  var VIEW_MODES = [1, 2, 4];
  var viewMode = Number(localStorage.getItem('wmux-web-view')) || 1;
  if (VIEW_MODES.indexOf(viewMode) < 0) viewMode = 1;

  function splitAllowed() { return document.documentElement.clientWidth >= SPLIT_MIN_WIDTH; }
  function effectiveMode() { return splitAllowed() ? viewMode : 1; }
  function tileFor(sessionId) {
    return tiles.filter(function (t) { return t.sessionId === sessionId; })[0] || null;
  }

  /**
   * Which panes a split shows: the current one first, then its OWN workspace's
   * panes in fleet order, and only then everything else.
   *
   * Filling straight from the global fleet order looked like a bug: picking a
   * pane in Workspace 1 left a Workspace 2 pane sitting beside it, so the split
   * silently mixed two contexts. A split is for watching one thing from several
   * angles, so it stays inside the chosen workspace while that workspace still
   * has panes to give, and spills over only to avoid leaving a tile empty.
   */
  function pickSessions(n) {
    var out = [];
    var cur = sessions.filter(function (x) { return x.id === currentSession; })[0];
    if (cur) out.push(cur);
    var seen = function (s) { return out.some(function (o) { return o.id === s.id; }); };
    // `workspace` is absent for panes that predate the env stamp; treat all of
    // those as one bucket rather than matching them against everything.
    var sameWs = function (s) {
      return cur ? (s.workspace || '') === (cur.workspace || '') : true;
    };
    for (var i = 0; i < sessions.length && out.length < n; i++) {
      if (sameWs(sessions[i]) && !seen(sessions[i])) out.push(sessions[i]);
    }
    for (var j = 0; j < sessions.length && out.length < n; j++) {
      if (!seen(sessions[j])) out.push(sessions[j]);
    }
    return out;
  }

  /** Close every tile's stream, dispose its terminal, drop its DOM. */
  function destroyTiles() {
    tiles.forEach(function (t) {
      if (t.es) { t.es.close(); t.es = null; }
      try { t.term.dispose(); } catch (e) { /* already torn down */ }
      t.term = null;
      if (t.el.parentNode) t.el.parentNode.removeChild(t.el);
    });
    tiles = [];
  }

  /** (Re)fill a tile header: status dot + workspace/agent label + cwd. */
  function renderTileHead(t) {
    var s = sessions.filter(function (x) { return x.id === t.sessionId; })[0] || { id: t.sessionId };
    t.head.innerHTML = '';
    var dot = document.createElement('span');
    dot.className = 'tile-dot';
    if (s.state === 'running' || s.state === 'idle') dot.setAttribute('data-state', s.state);
    t.head.appendChild(dot);
    appendLabel(t.head, labelFor(s), 'tile-ws', 'tile-name');
    var cwd = document.createElement('span');
    cwd.className = 'tile-cwd';
    cwd.textContent = shortenCwd(s.cwd);
    t.head.appendChild(cwd);
    if (t.ended) {
      var end = document.createElement('span');
      end.className = 'tile-end';
      end.textContent = 'ended';
      t.head.appendChild(end);
      t.el.setAttribute('data-ended', '1');
    }
  }

  function makeTile(s, isAttentionSource) {
    var el = document.createElement('div');
    el.className = 'tile';
    var head = document.createElement('div');
    head.className = 'tile-head';
    var body = document.createElement('div');
    body.className = 'tile-body';
    var scaler = document.createElement('div');
    scaler.className = 'tile-scaler';
    var host = document.createElement('div');
    scaler.appendChild(host);
    body.appendChild(scaler);
    el.appendChild(head);
    el.appendChild(body);
    // Attach BEFORE term.open(): xterm measures its container on open, and a
    // detached node measures as 0 and renders nothing.
    gridEl.appendChild(el);

    var tile = { sessionId: s.id, term: null, es: null, el: el, head: head, scaler: scaler, ended: false, repaints: 0 };
    tile.term = newTerm(s.cols, s.rows);
    tile.term.open(host);
    loadImageAddon(tile.term);
    // Same reason as the single-pane host: on iOS the keyboard only comes up
    // for a focus made inside a user gesture.
    host.addEventListener('click', function () { focusFromGesture(tile.term); });
    // Same wiring as the 1-up terminal, ONE function — a tile is where a swipe
    // matters most, since a quarter-screen pane shows barely any output at all.
    // The keys go to THIS tile's pane, not to whichever one is focused.
    attachTouchScroll(tile.term, host, {
      allowInput: function () { return allowInput; },
      sendKeys: function (seq) { sendTo(tile.sessionId, seq); },
      notify: touchScrollNotice
    });
    // Typing into a tile targets THAT tile's pane — and tapping it already
    // made it the focused one, so "input goes to the focused tile" holds.
    // Wired even while read-only: the grant can arrive later (#1844), and
    // sendTo() checks it on every call.
    //
    // Deliberately does NOT move focus: xterm's onData also carries the
    // terminal's AUTOMATIC replies (DSR cursor reports, device attributes)
    // that a TUI provokes on its own. Focusing here made every tile yank
    // focus back on each reply, which pinned the page to whichever pane
    // chattered most (caught in live dogfood — a tap looked like it did
    // nothing). Focus moves on an explicit tap only.
    tile.term.onData(gateUserInput(tile.term, function (d) {
      if (tile.repaints > 0) return; // parser reply to a replayed query
      if (dropsLeakedReport(tile.term, d)) return;
      sendTo(tile.sessionId, d);
    }));
    // Same copy/newline/paste handling as the 1-up terminal — Ctrl+C with a
    // selection must copy here too, never SIGINT the tile's process. Sends go
    // to THIS tile's pane, not whichever one is focused. Focus policy stays
    // local (a tile never grabs focus), which is why this is a caller arg.
    // A read-only split tile still needs copy — select-to-copy and
    // Ctrl+C-with-selection must work there, only typing is gated on
    // allowInput (the readOnly getter passed here decides newline/paste).
    attachTerminalKeys(tile.term, function (d) { sendTo(tile.sessionId, d); }, isReadOnly, function () { return paneAcceptsCsiU(tile.sessionId); }, function () { return paneAcceptsWin32(tile.sessionId); });
    renderTileHead(tile);
    el.addEventListener('pointerdown', function () { focusTile(tile); });

    var snapMeta = null; // see connect()
    tile.es = openStream(s.id, {
      attention: isAttentionSource,
      meta: function (m) {
        if (!m.resize) snapMeta = m;
        if (!m.resize && inlineImagesFromMeta(m)) applyInlineImages(inlineImagesEnabled);
        applyWindowsPty(tile.term, m);
        if (tile.term && m.cols && m.rows) tile.term.resize(m.cols, m.rows);
        rescale();
      },
      snapshot: function (bytes) {
        if (!snapMeta || typeof snapMeta.inlineImages !== 'boolean') refreshInlineImages();
        // Snapshot replays the pane's screen, kitty negotiation included —
        // reset before folding (see connect()'s snapshot for the rationale).
        foldKeyboardState(tile.sessionId, bytes, true);
        if (tile.term) {
          repaint(tile.term, bytes,
            function () { tile.repaints += 1; },
            function () { tile.repaints = Math.max(0, tile.repaints - 1); },
            staleReplayTail(snapMeta));
        }
        rescale();
        if (tile.sessionId === currentSession) setConn('live', 'live');
      },
      data: function (bytes) {
        foldKeyboardState(tile.sessionId, bytes, false);
        if (tile.term) tile.term.write(bytes);
      },
      exit: function () {
        tile.ended = true;
        renderTileHead(tile);
        if (tile.sessionId === currentSession) setConn('ended', 'ended');
      },
      open: function () { if (tile.sessionId === currentSession) setConn('live', 'live'); },
      error: function () {
        if (tile.sessionId === currentSession) setConn('reconnect', 'reconnecting…');
        diagnoseStreamError();
      }
    });
    tiles.push(tile);
    return tile;
  }

  function focusTile(t) {
    if (!t) return;
    tiles.forEach(function (x) {
      if (x === t) x.el.setAttribute('data-focus', '1');
      else x.el.removeAttribute('data-focus');
    });
    if (currentSession !== t.sessionId) {
      currentSession = t.sessionId;
      if (attn[currentSession]) delete attn[currentSession];
      var s = sessions.filter(function (x) { return x.id === currentSession; })[0];
      updateSwitcher(s);
      renderSheet();
      renderFleet();
      setConn(t.ended ? 'ended' : 'live', t.ended ? 'ended' : 'live');
    }
    if (allowInput && t.term) t.term.focus();
  }

  function showSingle() {
    destroyTiles();
    gridEl.setAttribute('hidden', '');
    gridEl.removeAttribute('data-mode');
    scalerEl.style.display = '';
    if (currentSession && !es) connect(currentSession);
    rescale();
  }

  function buildGrid(mode) {
    var picked = pickSessions(mode);
    // One live pane is not a split — a 2-up grid would be a tile plus a dead
    // cell. Stay 1-up until there is something to compare it with.
    if (picked.length < 2) { showSingle(); return; }

    // Compare the SET, not the order: pickSessions puts the focused pane first,
    // so an order-sensitive check would rebuild the whole grid (and reflash every
    // stream) on the first poll after a tap, shuffling tiles under the user's
    // finger. Panes only move when the fleet itself changes.
    var want = picked.map(function (s) { return s.id; }).sort().join(',');
    var have = tiles.map(function (t) { return t.sessionId; }).sort().join(',');
    if (have === want) {
      // Same panes on screen: refresh labels/status only.
      tiles.forEach(renderTileHead);
      return;
    }

    destroyTiles();
    // The 1-up stream and terminal must not survive behind the grid — that is
    // exactly how a "hidden" viewer keeps a stream open forever.
    if (es) { es.close(); es = null; }
    if (term) { try { term.dispose(); } catch (e) { /* ignore */ } term = null; }
    scalerEl.style.display = 'none';
    hideOverlay();
    gridEl.removeAttribute('hidden');
    gridEl.setAttribute('data-mode', String(picked.length));
    picked.forEach(function (s, i) { makeTile(s, i === 0); });
    focusTile(tileFor(currentSession) || tiles[0]);
    rescale();
  }

  function updateViewButtons() {
    var mode = effectiveMode();
    Array.prototype.forEach.call(document.querySelectorAll('.kb-view'), function (btn) {
      btn.setAttribute('aria-pressed', Number(btn.getAttribute('data-view')) === mode ? 'true' : 'false');
    });
  }

  function applyViewMode() {
    if (!sessions.length) return;   // the empty-state overlay owns the stage
    updateViewButtons();
    if (effectiveMode() === 1) showSingle();
    else buildGrid(effectiveMode());
  }

  Array.prototype.forEach.call(document.querySelectorAll('.kb-view'), function (btn) {
    btn.addEventListener('click', function () {
      var next = Number(btn.getAttribute('data-view'));
      if (VIEW_MODES.indexOf(next) < 0) return;
      viewMode = next;
      try { localStorage.setItem('wmux-web-view', String(next)); } catch (e) { /* private mode */ }
      applyViewMode();
    });
  });

  /**
   * Switch which pane the page is centred on. In a split that means focusing
   * the tile if it is already up, or rebuilding the grid around it if not.
   */
  function selectSession(sessionId) {
    if (sessionId === currentSession && tileFor(sessionId)) return;
    if (effectiveMode() > 1 && tiles.length) {
      var t = tileFor(sessionId);
      if (t) { focusTile(t); return; }
      currentSession = sessionId;
      if (attn[sessionId]) delete attn[sessionId];
      buildGrid(effectiveMode());
      var s = sessions.filter(function (x) { return x.id === sessionId; })[0];
      updateSwitcher(s);
      renderSheet();
      renderFleet();
      return;
    }
    connect(sessionId);
  }

  // Dogfood hook: the split view's real risk is a leaked stream or terminal, so
  // expose the counts a driver can assert on after switching modes.
  window.__wmuxWeb = function () {
    return {
      mode: effectiveMode(),
      stored: viewMode,
      tiles: tiles.length,
      streams: (es ? 1 : 0) + tiles.filter(function (t) { return !!t.es; }).length,
      terms: (term ? 1 : 0) + tiles.filter(function (t) { return !!t.term; }).length,
      xtermNodes: document.querySelectorAll('.xterm').length,
      focused: currentSession
    };
  };

  function loadSessions() {
    return api('/api/sessions').then(function (r) { return r.json(); }).then(function (data) {
      sessions = data.sessions || [];
      renderSheet();
      renderFleet();
      startFleetPolling();
      // After the fleet is known, so a replayed event can be labelled with its
      // pane's name instead of a raw session id.
      openAttentionStream();
      if (!sessions.length) {
        switcherEl.disabled = true;
        updateSwitcher(null);
        setConn('ended', 'no panes');
        showOverlay('empty', 'No live panes', 'Start a session in wmux and it will appear here automatically.');
        return;
      }
      switcherEl.disabled = false;
      if (!currentSession || !sessions.filter(function (x) { return x.id === currentSession; })[0]) {
        currentSession = sessions[0].id;
      }
      applyViewMode();
    });
  }

  ovRetry.addEventListener('click', function () { init(); });

  if (authForm) {
    authForm.addEventListener('submit', function (e) {
      e.preventDefault();
      var t = (authInput.value || '').trim();
      if (!t) return;
      token = t;
      storeToken(token);
      init();
    });
  }

  // ── pairing ────────────────────────────────────────────────────────────────
  // Trade a short single-use code for the real token (GET /api/pair, the only
  // unauthenticated API route). On success store the token and land on '/'.
  function showPairing() {
    showOverlay('pair', 'Pair this device', 'Enter the 8-character code shown by wmux web.');
    setConn('error', 'no access');
    if (pairErr) pairErr.textContent = '';
    if (codeInput) { codeInput.value = ''; setTimeout(function () { codeInput.focus(); }, 50); }
  }
  function showTokenForm() {
    requireToken(false);
  }

  var toPair = $('#ov-to-pair');
  var toToken = $('#ov-to-token');
  if (toPair) toPair.addEventListener('click', function () { showPairing(); });
  if (toToken) toToken.addEventListener('click', function () { showTokenForm(); });

  if (pairForm) {
    pairForm.addEventListener('submit', function (e) {
      e.preventDefault();
      var code = (codeInput.value || '').trim().toUpperCase();
      if (pairErr) pairErr.textContent = '';
      if (code.length !== 8) { if (pairErr) pairErr.textContent = 'Enter all 8 characters.'; return; }
      fetch('/api/pair?code=' + encodeURIComponent(code)).then(function (r) {
        return r.json().then(function (body) { return { status: r.status, body: body }; });
      }).then(function (res) {
        if (res.status === 200 && res.body && res.body.token) {
          storeToken(res.body.token);
          // Land on the app root with the token already stored.
          location.replace('/');
          return;
        }
        var msg = 'Pairing failed.';
        if (res.body && res.body.error === 'expired') msg = 'This code has expired. Ask for a new one.';
        else if (res.body && res.body.error === 'too many attempts') msg = 'Too many attempts — the code is locked.';
        else if (res.body && typeof res.body.attemptsLeft === 'number') {
          msg = 'Wrong code — ' + res.body.attemptsLeft + ' attempt' + (res.body.attemptsLeft === 1 ? '' : 's') + ' left.';
        } else if (res.body && typeof res.body.detail === 'string' && res.body.detail) {
          // The server refuses some pairings on purpose — minting a durable
          // device secret over a plaintext bind, most of all — and sends back
          // the way out with it. Dropping that on the floor turns a refusal
          // that explains itself into a dead end, which is exactly what it
          // looked like in dogfooding.
          msg = res.body.detail;
        }
        if (pairErr) pairErr.textContent = msg;
      }).catch(function () {
        if (pairErr) pairErr.textContent = 'Could not reach the server.';
      });
    });
  }

  function isReadOnly() { return !allowInput; }

  /**
   * #1844: the desktop can change this device's input grant while the page is
   * open (Paired devices → "can type"). Everything on the page that depends on
   * it follows from here, so an open viewer changes without a reload. The
   * server still checks the grant on every write; this only decides what the
   * page offers. `force` renders even when the value is unchanged (init).
   */
  // Bumped on every grant change. A /api/config answer applies only if no
  // change landed after its request started: a poll sent while input was
  // allowed must not undo a revoke a 403 or a stream probe applied meanwhile.
  var grantSeq = 0;
  function applyInputGrant(next, force) {
    if (next === allowInput && !force) return;
    grantSeq += 1;
    var gained = next && !allowInput;
    allowInput = next;
    bannerEl.textContent = allowInput ? 'input enabled' : 'read-only';
    bannerEl.setAttribute('data-mode', allowInput ? 'rw' : 'ro');
    // A read-only viewer showing dead keys would be a lie.
    if (allowInput) {
      buildKeybar();
      kbAgentBtn.removeAttribute('hidden');
    } else {
      kbKeysEl.innerHTML = '';
      kbAgentBtn.setAttribute('hidden', '');
      kbAgentBtn.setAttribute('aria-expanded', 'false');
      kbAgentRow.setAttribute('hidden', '');
    }
    [term].concat(tiles.map(function (tl) { return tl.term; })).forEach(function (t) {
      if (t) t.options.disableStdin = !allowInput;
    });
    if (gained && term && !tiles.length) term.focus();
    if (!force) rescale();
  }

  // Re-read the grant while the page lives, on the same 10 s cadence the
  // browser app uses (src/renderer/web/webPty.ts CONFIG_REFRESH_MS).
  var GRANT_REFRESH_MS = 10000;
  var grantTimer = null;
  var grantInFlight = false;
  function refreshInputGrant() {
    // Not while the auth form is up: a refused token would re-raise it (and
    // clear what the user is typing into it) on every tick.
    if (grantInFlight || !token || overlayEl.getAttribute('data-show') === 'auth') return;
    grantInFlight = true;
    var asked = token;
    var askedSeq = grantSeq;
    api('/api/config', 'no-store').then(function (r) {
      return r.ok ? r.json() : null;
    }).then(function (cfg) {
      if (cfg && token === asked && grantSeq === askedSeq) applyInputGrant(cfg.allowInput === true);
    }).catch(function () { /* unreachable: the next tick asks again */ }).then(function () {
      grantInFlight = false;
    });
  }
  function startGrantPolling() {
    if (grantTimer) return;
    grantTimer = setInterval(refreshInputGrant, GRANT_REFRESH_MS);
  }

  function init() {
    if (!token) { requireToken(false); return; }
    setConn('connecting', 'connecting…');
    showOverlay('loading', 'Connecting to wmux', 'Attaching to the daemon and loading live panes.');
    api('/api/config').then(function (r) { return r.json(); }).then(function (cfg) {
      // Absent on a daemon predating the switch, which reads as on; the wasm
      // probe still decides whether the addon can run at all.
      inlineImagesEnabled = cfg.inlineImages !== false;
      // The bar is always available for zoom; the keys only when input is on.
      keybarEl.removeAttribute('hidden');
      $('#kb-fit').setAttribute('aria-pressed', fitMode ? 'true' : 'false');
      applyInputGrant(cfg.allowInput === true, true);
      startGrantPolling();
      // Before any stream opens: a device credential cannot ride a query string,
      // so without a ticket in hand the first EventSource would 401. A no-op
      // for an operator-token session, which needs none.
      return ensureStreamTicket(false).then(function () { return loadSessions(); });
    }).catch(function (err) {
      if (err && err.message === 'unauthorized') return; // auth form already shown
      setConn('error', 'error');
      showOverlay('error', 'Cannot reach the daemon', 'The wmux web server did not respond. Check that it is still running.');
    });
  }

  // Service worker registers only in a secure context (localhost / HTTPS).
  // Over plain-HTTP tailnet it is skipped — the page still works as a normal
  // web app; only offline caching / Android install prompt are unavailable.
  if ('serviceWorker' in navigator && window.isSecureContext) {
    navigator.serviceWorker.register('/sw.js').catch(function () { /* registration is best-effort */ });
  }

  // The /pair route always opens the pairing screen (even if a stale token is
  // stored) — the operator explicitly navigated here to key in a code.
  if (location.pathname === '/pair' && pairQuery.hasDesktopCode(location.hash)) {
    // A COMPUTER pairing link, opened in a browser. It is meant for the wmux
    // app on another computer, so this page must not redeem it, must not put
    // it in the form, and must not leave it in the address bar. The code is
    // never read: only the marker is checked. The fragment never reached the
    // server, so dropping it here is the last copy this page holds.
    try { history.replaceState(null, '', location.pathname); } catch (e) { /* non-fatal */ }
    setConn('error', 'not paired');
    showOverlay(
      'info',
      'This link is for the wmux app',
      'Paste this link into the wmux app on the other computer. This browser was not paired.'
    );
  } else if (location.pathname === '/pair') {
    showPairing();
    // A scanned QR arrives as /pair?code=ABCD2345. Strip the code from the
    // address bar FIRST, before anything can fail: a code left parked in
    // history is the one write-down surface still open after the server's
    // Referrer-Policy: no-referrer, and it stays live for ten minutes if the
    // visitor closes the tab instead of finishing.
    var scanned = pairQuery.readPairCode(location.search);
    var cleaned = pairQuery.urlWithoutCode(location.pathname, location.search);
    if (cleaned && history.replaceState) {
      try { history.replaceState(null, '', cleaned); } catch (e) { /* non-fatal */ }
    }
    // Junk lands on the manual form rather than burning one of five attempts.
    if (scanned && codeInput && pairForm) {
      codeInput.value = scanned;
      pairForm.dispatchEvent(new Event('submit', { cancelable: true }));
    }
  } else {
    init();
  }
})();
