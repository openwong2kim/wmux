import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { useT } from '../../hooks/useT';
import { sanitizeTitle } from '../../../main/pty/titleDetect';
import { applyUnicodeWidthModel } from '../../../shared/terminalUnicode';
import {
  computeMirrorFontSize, computeMirrorGeometry, mirrorFitKey, mirrorResizeRequestKey,
  mirrorCeilingCellKey, shouldRequestRemoteResize, classifyResizeRefusal, resizeRetryDelayMs,
  planExternalReopen, initialExternalResizeState, DESK_PROBE_INTERVAL_MS,
  MAX_FIT_PASSES, MIN_MIRROR_FONT_SIZE,
} from './mirrorFit';
import { createMirrorGestureTracker, decideMirrorKeyWithRepeat, shouldHonorMirrorClipboardWrite } from './mirrorInput';
import { foldRemoteKeyboardState, INITIAL_REMOTE_KEYBOARD_STATE } from './keyboardProtocol';
import { CODEX_END_GRACE_MS, foldAtPromptCarry, noteCodexEndedByPrompt, noteCodexSlugChange, wantsAltEnterNewline } from '../../terminal/newlineKeys';
import { REMOTE_POLL_INTERVAL_MS, type RemotePaneSummary } from '../../../shared/remoteHosts';
import { useStore, type StoreState } from '../../stores';
import { terminalFontFamilyCss } from '../../utils/terminalFont';
import { createAutoSelectionCopy } from '../../utils/autoSelectionCopy';
import { pastePtyChunked } from '../../utils/clipboardChunk';
import { copySelectionWithFeedback, showCopyToastText } from '../../hooks/useTerminal';
import { t as translate } from '../../i18n';
import { XTERM_THEMES, extractXtermColors, type BuiltinThemeId, type ThemeId } from '../../themes';
import { resolveMinimumContrastRatio } from '../../tailwindPalette';
import { createOsc8LinkHandler, isLoopbackHref } from '../../terminal/osc8LinkHandler';
import { installAltClickTrackingGuard } from '../../utils/altClickUnderMouseTracking';
import { createOsc52Handler } from '../../utils/osc52Clipboard';
import { gateUserInput, type UserInputTerminal } from '../../../shared/terminal/userInputGate';
import { installShellPromptModeReset, shellPromptModeResetFor } from '../../../shared/terminal/shellPromptModeReset';
import { holdNewXtermReplies } from '../../../shared/terminal/replyParity';
import { applyConptyMode } from '../../../shared/terminal/conptyReflow';
import { fitsHeld, onFitsReleased } from '../../utils/layoutTransitionGate';
import type { RemoteSendSource } from '../../../shared/remoteUpload';
import { toPlatformClipboardText } from '../../../shared/clipboardText';
import { registerMirrorDropTarget, showRemoteSendNotice, type RegisterDrop } from './mirrorFileSend';

export interface RemoteMirrorTerminalProps {
  /** null while the pane attach is still in flight. */
  attachId: string | null;
  /** Set when the attach itself failed (e.g. a rejected paneAttach). */
  error?: string;
  /** The attach was refused because the host is on plain http to another
   *  machine: show the needs-HTTPS line and take no input. */
  insecureTransport?: boolean;
  /** True when the remote host was started without --allow-input — writes
   *  must be swallowed locally rather than silently dropped server-side. */
  readOnly?: boolean;
  /** #1086/#1091 — fired, already run through {@link sanitizeTitle}, whenever
   *  the remote shell sets its window title via OSC 0/2 (e.g. a `rename`
   *  command) — xterm's own parser extracts the OSC payload; this component
   *  sanitizes it the same way PTYBridge does for a local pane before handing
   *  it up. Optional: RemoteWorkspaceView's mirror-grid cells have no
   *  per-surface title to update and pass nothing. */
  onTitleChange?: (title: string) => void;
  /** The paired host's label, named in the toast when the remote app sets
   *  the local clipboard. */
  hostLabel?: string;
  /** The paired host's id — flags the host's rows when it rejects the
   *  credential, so the workspace view and the sidebar say so too. */
  hostId?: string;
  /** The remote session this mirror shows. With `hostId` it finds the pane's
   *  row in the host's pane list (#1754). */
  sessionId?: string;
  /** Keep the user's font size: a grid the box cannot hold scrolls instead of
   *  shrinking (a shadow workspace — the host owns geometry, the viewer
   *  letterboxes). The resize request to the host is unchanged. */
  fixedFont?: boolean;
  /** The tab surface this mirror is shown in: a file dropped on it is sent to the host. */
  dropSurfaceId?: string;
}

/** Decode a base64 payload into raw bytes and hand it to xterm as-is — the
 *  same pattern useTerminal.ts uses for its dead-snapshot repaint
 *  (`Uint8Array.from(atob(b64), c => c.charCodeAt(0))`), so multi-byte UTF-8
 *  sequences split across the wire boundary decode correctly via xterm's own
 *  parser instead of a lossy JS string round-trip. */
function decodeBase64Bytes(b64: string): Uint8Array {
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

/** One latin1 view per chunk, shared by the keyboard and prompt folds: every
 *  sequence either one looks for is ASCII, which latin1 keeps exact. */
const latin1 = new TextDecoder('latin1');

/** #1754 — this mirror's row in its host's last pane list, or undefined. A
 *  stale host's row is frozen, so it is not read. */
function findRemotePane(
  state: Pick<StoreState, 'remoteWorkspaces'>,
  hostId: string | undefined,
  sessionId: string | undefined,
): RemotePaneSummary | undefined {
  if (!hostId || !sessionId) return undefined;
  for (const attached of state.remoteWorkspaces) {
    if (attached.stale || attached.hostId !== hostId) continue;
    const pane = attached.panes.find((p) => p.sessionId === sessionId);
    if (pane) return pane;
  }
  return undefined;
}

/** #1754 — the end-of-Codex latch, widened by one pane-list poll: a mirror
 *  hears the host drop the stale slug only on its next poll. */
const MIRROR_CODEX_END_GRACE_MS = CODEX_END_GRACE_MS + REMOTE_POLL_INTERVAL_MS;

/** Trailing debounce for box-size-driven fits. A divider drag emits a resize
 *  every frame; restyling the font that often re-measures the character and
 *  clears xterm's width cache, once per mirror, six mirrors deep. */
const FIT_DEBOUNCE_MS = 150;

/** Mirrors `WebTerminalServer`'s own floor for `POST /api/sessions/:id/resize`
 *  (`MIN_REQUESTED_COLS`/`MIN_REQUESTED_ROWS`) — asking for less only earns a
 *  400 the daemon would otherwise have to spend a round trip explaining. */
const MIN_REMOTE_RESIZE_COLS = 40;
const MIN_REMOTE_RESIZE_ROWS = 8;

/**
 * One @xterm/xterm mirror of a single remote pane.
 *
 * Geometry has a single WRITER — `term.resize()` is only ever called from the
 * remote's own events (meta on attach, resize afterwards), never predicted
 * locally — but, since #1322, this component is no longer read-only about
 * geometry: `runFit` also asks the remote daemon to resize its PTY to fill the
 * box, through the same `POST /api/sessions/:id/resize` route the phone
 * companion already uses (#766, `RemoteHostClient.resizeSession`). That
 * request can be refused (`409 desk-owns-size` — a desk viewer on the REMOTE
 * host currently owns the size) or simply fail (host offline); either way this
 * component falls back to the original behaviour, `computeMirrorFontSize`
 * shrinking (never growing past) the local font until the remote's ACTUAL
 * grid fits the box, letterboxed by the parent's CSS for whatever residue is
 * left. So a container/remote aspect mismatch is resolved by a real PTY
 * resize when the daemon grants one, and by local font-shrink + letterbox
 * when it does not — the fallback is not a regression, it is what made this
 * safe to ship without a protocol bump.
 */
export default function RemoteMirrorTerminal({ attachId, error, insecureTransport = false, readOnly, onTitleChange, hostLabel, hostId, sessionId, fixedFont = false, dropSurfaceId }: RemoteMirrorTerminalProps) {
  const t = useT();
  // Ref, same reason as readOnlyRef below: the title subscription is wired
  // once inside the mount-only effect, and a parent re-render passing a new
  // closure must not tear down and re-attach the whole terminal.
  const onTitleChangeRef = useRef(onTitleChange);
  onTitleChangeRef.current = onTitleChange;
  /** The clipping box. Its content size is what the remote grid must fit in. */
  const boxRef = useRef<HTMLDivElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const [exited, setExited] = useState(false);
  const [disconnected, setDisconnected] = useState(false);
  /** The stream ended because the host rejected this computer's credential —
   *  says "pair again" instead of the generic connection-lost line. */
  const [authRejected, setAuthRejected] = useState(false);
  /** The host is on plain http to another machine: its token is never sent. */
  const [insecure, setInsecure] = useState(false);
  // Read via ref inside the attach-lifecycle effect below so a readOnly
  // flip (allowInput probe resolving after mount) doesn't tear down and
  // re-subscribe the whole attach — only paneWrite needs the live value.
  const readOnlyRef = useRef(readOnly);
  /**
   * What the remote app has asked for in the way of key encodings, folded from
   * its own output. A ref, not state: the key handler reads it synchronously
   * and nothing renders from it.
   */
  const remoteKeyboardRef = useRef(INITIAL_REMOTE_KEYBOARD_STATE);
  /**
   * #1754 — this mirror's row in the host's pane list (kept by a store
   * subscription, so neither a key nor an output chunk walks the store), the
   * remote shell's prompt state folded from its own output the way a local
   * pane folds it (OSC 133;A / 133;C), the end-of-Codex latch, and the
   * unscanned tail of the last chunk. See useTerminal.
   */
  const remotePaneRef = useRef<RemotePaneSummary | undefined>(undefined);
  const atPromptRef = useRef(false);
  const codexEndedAtRef = useRef<number | null>(null);
  const promptTailRef = useRef('');
  // A host that rejected the credential takes no input either: swallow it
  // locally instead of POSTing writes the host will refuse.
  readOnlyRef.current = readOnly || authRejected || insecure || insecureTransport;
  const hostIdRef = useRef(hostId);
  hostIdRef.current = hostId;
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  const hostLabelRef = useRef(hostLabel);
  hostLabelRef.current = hostLabel;
  // Same reason: the key handler is installed once, at mount, and needs the
  // CURRENT attach to write to. Listing `attachId` in that effect's deps would
  // re-create the terminal on every reconnect and drop the mirrored scrollback.
  const attachIdRef = useRef(attachId);
  attachIdRef.current = attachId;

  // Set by the terminal effect below: upload files to the host and type their
  // paths, in this mirror's own paste mode. A drop on this mirror's surface
  // reaches it through the registry (AppLayout owns the app-wide drop listener).
  const sendFilesRef = useRef<((source: 'clipboard-image' | RegisterDrop) => void) | null>(null);
  useEffect(() => {
    if (!dropSurfaceId) return;
    return registerMirrorDropTarget(dropSurfaceId, (registerDrop) => sendFilesRef.current?.(registerDrop));
  }, [dropSurfaceId]);

  /**
   * How many snapshot repaints are currently being fed to the parser. Second
   * line of defence behind {@link gateUserInput}: should the user-input signal
   * ever be unavailable, a replay — where a snapshot's worth of queries arrives
   * at once — still cannot answer.
   *
   * A COUNT, not a flag. xterm parses a large write in ~12 ms slices, so a
   * second repaint can start while the first is still being consumed — and with
   * a boolean the first callback would open the gate while the second snapshot
   * was still parsing.
   *
   * A repaint cannot distinguish a reply from a keystroke the user raced into
   * the same window, so the gate suppresses `paneWrite` outright. Repaint
   * windows are milliseconds; losing a keystroke to one is far cheaper than
   * injecting query answers into a live remote shell.
   */
  const repaintDepthRef = useRef(0);

  /**
   * The same visual settings a local pane gets.
   *
   * A mirror is still one of this app's terminals, and it sits in the sidebar
   * next to local ones. Constructing it bare left it on xterm's own defaults —
   * `monospace` at 15px against a black background — so it rendered in a
   * different face, one pixel larger, and outside the theme's ANSI palette
   * (DESIGN.md: terminal content owns that palette). Visible as "why is this
   * pane slightly bolder and bigger", which is exactly what it was.
   */
  const terminalFontSize = useStore((s) => s.terminalFontSize);
  const terminalFontFamily = useStore((s) => s.terminalFontFamily);
  const terminalCursorStyle = useStore((s) => s.terminalCursorStyle);
  const theme = useStore((s) => s.theme) as ThemeId;
  const customThemeColors = useStore((s) => s.customThemeColors);
  // Memoised on identity, not just value. `extractXtermColors` builds a new
  // object every call, so a custom theme would hand the settings effect below a
  // dep that never compares equal — re-assigning `options.theme` on every
  // parent render, and with it an xterm ColorSet rebuild, a glyph-atlas clear
  // and a full refresh. Builtin themes come from a module constant and were
  // already stable; this makes custom ones behave the same.
  const xtermTheme = useMemo(
    () => (theme === 'custom' && customThemeColors
      ? extractXtermColors(customThemeColors)
      : XTERM_THEMES[theme as BuiltinThemeId] ?? XTERM_THEMES['catppuccin-mocha']),
    [theme, customThemeColors],
  );
  // True-colour foregrounds from remote TUIs land here the same way they do
  // locally, so the same contrast floor applies — see useTerminal.ts for why
  // dark themes get a lower one.
  const minimumContrastRatio = useMemo(
    () => resolveMinimumContrastRatio(xtermTheme.background),
    [xtermTheme],
  );

  // Read inside the mount effect without joining its deps — same discipline as
  // `readOnlyRef` above. The effect must stay `[]`-keyed (see below), but it
  // still needs the CURRENT settings at construction so the first paint is
  // already correct rather than flashing xterm's defaults.
  const terminalFontSizeRef = useRef(terminalFontSize);
  terminalFontSizeRef.current = terminalFontSize;
  const terminalFontFamilyRef = useRef(terminalFontFamily);
  terminalFontFamilyRef.current = terminalFontFamily;
  const terminalCursorStyleRef = useRef(terminalCursorStyle);
  terminalCursorStyleRef.current = terminalCursorStyle;
  const xtermThemeRef = useRef(xtermTheme);
  xtermThemeRef.current = xtermTheme;
  const minimumContrastRatioRef = useRef(minimumContrastRatio);
  minimumContrastRatioRef.current = minimumContrastRatio;

  /**
   * Fit bookkeeping, per box size.
   *
   * `boxKey` is every input the answer depends on. When it changes the fit
   * starts over — that is how a mirror that shrank for a narrow window grows
   * back when the window widens. While it is unchanged, `settled` forbids
   * growing (see mirrorFit.ts: the cell-metric staircase oscillates without
   * that rule) and `passes` caps the measure→apply loop.
   */
  const fitStateRef = useRef({ boxKey: '', settled: undefined as number | undefined, passes: 0 });
  const fitFrameRef = useRef<number | null>(null);
  const fitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** When the pending timer is due. A later request never postpones it. */
  const fitDueAtRef = useRef(0);
  /** A fit pass skipped while a layout transition held fits. */
  const fitHeldDebtRef = useRef(false);
  /** The user's terminal font size is the fit's UPPER BOUND, not its output —
   *  read through a ref so the fit callback can stay identity-stable. */
  const maxFontSizeRef = useRef(terminalFontSize);
  const fixedFontRef = useRef(fixedFont);
  fixedFontRef.current = fixedFont;
  maxFontSizeRef.current = terminalFontSize;

  /**
   * The resize request, decided once per {@link mirrorResizeRequestKey} — box
   * size, font ceiling, face, pixel ratio — never per remote grid: a grant
   * changes the remote grid, and a decision keyed on it re-armed itself on
   * every grant (see mirrorFit.ts). `consumed` is the key whose decision is
   * done: asked and answered (granted, or refused for good), or nothing to ask.
   */
  const consumedRequestKeyRef = useRef<string | null>(null);
  /** The request key the latest fit pass computed. */
  const currentRequestKeyRef = useRef<string | null>(null);
  /** The request on the wire or waiting to be retried. Identity-compared: a
   *  reply for anything but the current object is stale. */
  const inflightRef = useRef<{ key: string } | null>(null);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const deskProbeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const externalTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Grids that are the echo of this mirror's own latest request (asked for,
   *  and what the host applied). A resize carrying one of them is our grant
   *  coming back, and must never re-open the decision. */
  const echoGridsRef = useRef<Set<string>>(new Set());
  /** When the host last granted a request of ours. */
  const lastGrantAtRef = useRef(-Infinity);
  const externalStateRef = useRef(initialExternalResizeState());

  /** Cell size measured while the mirror was drawn at the font ceiling, keyed
   *  by {@link mirrorCeilingCellKey}. xterm's cell size is a staircase in the
   *  font size, so a request is only ever computed from this measurement —
   *  never extrapolated from a shrunk font. */
  const ceilingCellRef = useRef<{ key: string; width: number; height: number } | null>(null);

  /** Whether the remote's grid has arrived (a meta, or the first resize).
   *  Before it, `term.cols` is xterm's default and a request would be noise. */
  const gridKnownRef = useRef(false);

  const clearRequestTimers = useCallback(() => {
    for (const ref of [retryTimerRef, deskProbeTimerRef, externalTimerRef]) {
      if (ref.current !== null) {
        clearTimeout(ref.current);
        ref.current = null;
      }
    }
  }, []);

  /** Forget every decision, e.g. for a new attach. */
  const resetRequestState = useCallback(() => {
    clearRequestTimers();
    consumedRequestKeyRef.current = null;
    inflightRef.current = null;
    echoGridsRef.current = new Set();
    lastGrantAtRef.current = -Infinity;
    externalStateRef.current = initialExternalResizeState();
  }, [clearRequestTimers]);

  /** Re-open the decision for the current key, unless a request is already
   *  out for it, and run a fit pass to make it. */
  const reopenDecision = useCallback(() => {
    if (inflightRef.current && inflightRef.current.key === currentRequestKeyRef.current) return;
    consumedRequestKeyRef.current = null;
    scheduleFitRef.current();
  }, []);

  /**
   * Ask the remote daemon to resize the PTY to `cols × rows` — the preferred
   * fix for a box/grid mismatch, with font-shrink covering the box meanwhile.
   * The grant itself reaches the mirror through `onPaneResize`; the reply here
   * only decides whether this key's decision is done:
   * - accepted: done.
   * - `desk-owns-size`: done, but asked again every DESK_PROBE_INTERVAL_MS
   *   while nothing changes, because the host sends no event when its own
   *   window stops showing the pane.
   * - rate-limited / transient: retried with backoff while the attach and the
   *   key are still current; done once the backoff runs out.
   * - anything else: done.
   */
  const sendResizeRequest = useCallback((key: string, cols: number, rows: number, attempt: number) => {
    const id = attachIdRef.current;
    const remote = window.electronAPI?.remote;
    if (!id || !remote?.paneResize) return;
    const request = { key };
    inflightRef.current = request;
    echoGridsRef.current = new Set([`${cols}x${rows}`]);
    const current = () =>
      inflightRef.current === request && attachIdRef.current === id && currentRequestKeyRef.current === key;
    const settle = (res: { ok: true; cols: number; rows: number } | { ok: false; reason: string }) => {
      if (!current()) {
        if (inflightRef.current === request) {
          inflightRef.current = null;
          scheduleFitRef.current();
        }
        return;
      }
      inflightRef.current = null;
      if (res.ok) {
        echoGridsRef.current.add(`${res.cols}x${res.rows}`);
        lastGrantAtRef.current = Date.now();
        consumedRequestKeyRef.current = key;
        return;
      }
      const kind = classifyResizeRefusal(res.reason);
      if (kind === 'retry') {
        const delay = resizeRetryDelayMs(attempt);
        if (delay !== null) {
          inflightRef.current = request;
          retryTimerRef.current = setTimeout(() => {
            retryTimerRef.current = null;
            if (!current()) {
              if (inflightRef.current === request) inflightRef.current = null;
              scheduleFitRef.current();
              return;
            }
            sendResizeRequestRef.current(key, cols, rows, attempt + 1);
          }, delay);
          return;
        }
      }
      consumedRequestKeyRef.current = key;
      if (kind === 'desk') {
        if (deskProbeTimerRef.current !== null) clearTimeout(deskProbeTimerRef.current);
        deskProbeTimerRef.current = setTimeout(() => {
          deskProbeTimerRef.current = null;
          if (attachIdRef.current === id && consumedRequestKeyRef.current === key) reopenDecision();
        }, DESK_PROBE_INTERVAL_MS);
      }
    };
    remote.paneResize(id, cols, rows).then(
      settle,
      (err: unknown) => settle({ ok: false, reason: err instanceof Error ? err.message : String(err) }),
    );
  }, [reopenDecision]);
  const sendResizeRequestRef = useRef(sendResizeRequest);
  sendResizeRequestRef.current = sendResizeRequest;

  /** A resize this mirror did not ask for: the host's own window, or another
   *  viewer. Re-open the decision once, rate-limited, and yield to a party that
   *  keeps overriding our grants (see planExternalReopen). */
  const noteExternalResize = useCallback(() => {
    const delay = planExternalReopen(externalStateRef.current, Date.now(), lastGrantAtRef.current);
    if (delay === null) return;
    if (externalTimerRef.current !== null) clearTimeout(externalTimerRef.current);
    externalTimerRef.current = setTimeout(() => {
      externalTimerRef.current = null;
      externalStateRef.current.lastReopenAt = Date.now();
      reopenDecision();
    }, delay);
  }, [reopenDecision]);

  /**
   * One measure→decide→apply pass, run from an animation frame so it lands
   * after layout rather than in the middle of an observer callback. It is NOT
   * a read/write batcher: each mirror still reads its own box and then writes
   * its own font. The debounce below is what keeps that cost off the drag path.
   */
  const runFit = useCallback(() => {
    const term = termRef.current;
    const box = boxRef.current;
    if (!term || !box) return;
    // `.xterm-screen` is the only element carrying the grid's natural size —
    // xterm gives it explicit px dimensions, while `.xterm` is a block and
    // simply takes the container's width. offsetWidth/Height are LAYOUT values,
    // so unlike getBoundingClientRect they cannot feed back into themselves.
    const screen = term.element?.querySelector('.xterm-screen') as HTMLElement | null;
    if (!screen) return;

    const boxWidth = box.clientWidth;
    const boxHeight = box.clientHeight;
    const state = fitStateRef.current;
    const boxKey = mirrorFitKey({
      boxWidth,
      boxHeight,
      cols: term.cols,
      rows: term.rows,
      maxFontSize: maxFontSizeRef.current,
      fontFamily: terminalFontFamilyRef.current,
    });
    // Remember the real cell size whenever the mirror is drawn at the ceiling.
    // Same clamp computeMirrorGeometry applies, so the two agree on "ceiling".
    const dpr = window.devicePixelRatio || 1;
    const ceiling = Math.max(MIN_MIRROR_FONT_SIZE, maxFontSizeRef.current);
    const ceilingKey = mirrorCeilingCellKey({
      ceilingFontSize: ceiling,
      fontFamily: terminalFontFamilyRef.current,
      devicePixelRatio: dpr,
    });
    if (
      term.options.fontSize === ceiling &&
      term.cols > 0 && term.rows > 0 &&
      screen.offsetWidth > 0 && screen.offsetHeight > 0
    ) {
      ceilingCellRef.current = {
        key: ceilingKey,
        width: screen.offsetWidth / term.cols,
        height: screen.offsetHeight / term.rows,
      };
    }

    // The resize request: decided once per box size, not once per remote grid.
    const requestKey = mirrorResizeRequestKey({
      boxWidth,
      boxHeight,
      maxFontSize: maxFontSizeRef.current,
      fontFamily: terminalFontFamilyRef.current,
      devicePixelRatio: dpr,
    });
    if (requestKey !== currentRequestKeyRef.current) {
      // The user changed something on this side: a fresh decision, and any
      // standing yield to another viewer or pending desk probe is void.
      currentRequestKeyRef.current = requestKey;
      externalStateRef.current = initialExternalResizeState();
      clearRequestTimers();
    }
    const pending = inflightRef.current !== null && inflightRef.current.key === requestKey;
    if (
      gridKnownRef.current && !pending &&
      requestKey !== consumedRequestKeyRef.current &&
      boxWidth > 0 && boxHeight > 0
    ) {
      const cell = ceilingCellRef.current && ceilingCellRef.current.key === ceilingKey
        ? ceilingCellRef.current
        : null;
      if (!cell) {
        // Measure before deciding: draw at the ceiling for one pass, and let
        // the fit start over from there. Deciding from an extrapolation
        // instead would spend this key on a grid a cell or two off.
        if (term.options.fontSize !== ceiling && screen.offsetWidth > 0 && screen.offsetHeight > 0) {
          term.options.fontSize = ceiling;
          state.boxKey = '';
          scheduleFit();
          return;
        }
      } else {
        const ideal = computeMirrorGeometry({
          boxWidth,
          boxHeight,
          cols: term.cols,
          rows: term.rows,
          renderedWidth: screen.offsetWidth,
          renderedHeight: screen.offsetHeight,
          currentFontSize: term.options.fontSize ?? maxFontSizeRef.current,
          maxFontSize: maxFontSizeRef.current,
          ceilingCell: cell,
        });
        if (ideal) {
          // A box narrower than the route's floor asks for the floor, not for
          // nothing: skipping left an 80-col grid squeezed into the box at a
          // ~6px font, where the floor costs only a slight shrink. A grid
          // already below the floor is never grown to it: that would crop a
          // pane the font fit still shows whole.
          const target = {
            cols: Math.max(ideal.cols, MIN_REMOTE_RESIZE_COLS),
            rows: Math.max(ideal.rows, MIN_REMOTE_RESIZE_ROWS),
          };
          const growsPastBox =
            (ideal.cols < MIN_REMOTE_RESIZE_COLS && term.cols < MIN_REMOTE_RESIZE_COLS) ||
            (ideal.rows < MIN_REMOTE_RESIZE_ROWS && term.rows < MIN_REMOTE_RESIZE_ROWS);
          // Only worth a round trip (and a SIGWINCH on the remote) when the grid
          // is off by more than the font fit can absorb.
          if (!growsPastBox && shouldRequestRemoteResize(target, term.cols, term.rows)) {
            sendResizeRequest(requestKey, target.cols, target.rows, 0);
          } else {
            consumedRequestKeyRef.current = requestKey;
            inflightRef.current = null;
            clearRequestTimers();
          }
        }
      }
    }

    if (fixedFontRef.current) {
      // No shrink: the box scrolls whatever the user's font cannot hold.
      if (term.options.fontSize !== ceiling) {
        term.options.fontSize = ceiling;
        scheduleFit();
      }
      return;
    }

    if (boxKey !== state.boxKey) {
      state.boxKey = boxKey;
      state.settled = undefined;
      state.passes = 0;
    } else if (state.passes >= MAX_FIT_PASSES) {
      return;
    }
    state.passes += 1;

    const currentFontSize = term.options.fontSize ?? maxFontSizeRef.current;
    // With the ceiling cell measured, "does the grid fit at the user's font?"
    // has an exact answer. Take it: the linear prediction below, made from a
    // shrunk font's cells, can land half a point short, and the shrink-only
    // guard would then hold the mirror below the configured font for good.
    const measuredCell = ceilingCellRef.current && ceilingCellRef.current.key === ceilingKey
      ? ceilingCellRef.current
      : null;
    if (
      measuredCell &&
      term.cols * measuredCell.width <= boxWidth &&
      term.rows * measuredCell.height <= boxHeight
    ) {
      state.settled = ceiling;
      if (currentFontSize !== ceiling) {
        term.options.fontSize = ceiling;
        scheduleFit();
      }
      return;
    }
    const { fontSize } = computeMirrorFontSize({
      boxWidth,
      boxHeight,
      cols: term.cols,
      rows: term.rows,
      renderedWidth: screen.offsetWidth,
      renderedHeight: screen.offsetHeight,
      currentFontSize,
      maxFontSize: maxFontSizeRef.current,
      settledFontSize: state.settled,
    });
    if (fontSize === null) return;
    // Answer accepted even when it changes nothing: recording it is what arms
    // the shrink-only guard for the next pass. Without this the "already the
    // right size" pass leaves the guard unset, and the staircase is free to
    // walk back up on the pass after it.
    if (fontSize === currentFontSize) {
      state.settled = fontSize;
      return;
    }

    state.settled = fontSize;
    term.options.fontSize = fontSize;
    // xterm re-measures the character on the next render, so the number this
    // pass predicted is only confirmed by the NEXT measurement. Schedule it.
    scheduleFit();
  }, []);

  /**
   * Coalesce to one pass per frame. `delayMs` debounces the continuous case (a
   * divider drag) so the font — and with it xterm's char measurement and width
   * cache — is not restyled on every frame of the drag.
   *
   * A pending request is never pushed BACK: a discrete event asking for an
   * immediate fit (a remote resize, a settings change) would otherwise be
   * delayed to the tail of whatever stream of observer callbacks happens to be
   * running, leaving the cropped frame on screen for the whole of it.
   */
  const scheduleFit = useCallback((delayMs = 0) => {
    const dueAt = Date.now() + delayMs;
    if (fitTimerRef.current !== null) {
      if (dueAt >= fitDueAtRef.current) return; // already scheduled at least this soon
      clearTimeout(fitTimerRef.current);
    }
    // A frame already queued by an earlier request would fire outside this
    // debounce window and run an extra pass.
    if (fitFrameRef.current !== null) {
      cancelAnimationFrame(fitFrameRef.current);
      fitFrameRef.current = null;
    }
    fitDueAtRef.current = dueAt;
    fitTimerRef.current = setTimeout(() => {
      fitTimerRef.current = null;
      fitFrameRef.current = requestAnimationFrame(() => {
        fitFrameRef.current = null;
        // An animated layout change (the sidebar toggle) holds fits: a pass
        // now would ask the remote for a mid-animation grid. The release
        // below runs the one pass instead.
        if (fitsHeld()) {
          fitHeldDebtRef.current = true;
          return;
        }
        runFit();
      });
    }, delayMs);
  }, [runFit]);

  useEffect(() => onFitsReleased(() => {
    if (!fitHeldDebtRef.current) return;
    fitHeldDebtRef.current = false;
    scheduleFit();
  }), [scheduleFit]);

  // Re-fit when the box changes size. A mirror in a non-active workspace lives
  // inside `display:none` (WorkspaceCenter's hidden-but-alive rule), where every
  // measurement is 0 and computeMirrorFontSize declines to decide — this
  // observer's 0 → real transition when the workspace is selected is what makes
  // the deferred fit happen.
  useEffect(() => {
    const box = boxRef.current;
    if (!box || typeof ResizeObserver === 'undefined') return;
    // Through the layout-transition gate: ticks during a held transition
    // become one fit on release, never one remote resize per frame.
    const ro = new ResizeObserver(() => {
      if (fitsHeld()) {
        fitHeldDebtRef.current = true;
        return;
      }
      scheduleFit(FIT_DEBOUNCE_MS);
    });
    ro.observe(box);
    return () => ro.disconnect();
  }, [scheduleFit]);

  // Cancel in-flight fit work on unmount — a timer or frame firing against a
  // disposed terminal would throw inside a callback with no boundary above it.
  useEffect(() => () => {
    if (fitTimerRef.current !== null) clearTimeout(fitTimerRef.current);
    if (fitFrameRef.current !== null) cancelAnimationFrame(fitFrameRef.current);
  }, []);

  // Reached through a ref by the attach lifecycle below. That effect is keyed
  // on `attachId` alone on purpose — listing a callback in its deps means the
  // day that callback stops being identity-stable, every render tears down the
  // SSE stream and re-attaches it. Same discipline as `readOnlyRef`.
  const scheduleFitRef = useRef(scheduleFit);
  scheduleFitRef.current = scheduleFit;
  const noteExternalResizeRef = useRef(noteExternalResize);
  noteExternalResizeRef.current = noteExternalResize;

  // Request timers die with the component, like the fit's own.
  useEffect(() => clearRequestTimers, [clearRequestTimers]);

  // Moving the window to a display with another pixel ratio changes every cell
  // size: the measured ceiling cell is void and the box needs a new decision
  // (the request key carries the ratio). `resolution` only matches one exact
  // value, so the query is re-armed for the new ratio on every change.
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    let mql: MediaQueryList | null = null;
    const onChange = () => {
      ceilingCellRef.current = null;
      arm();
      scheduleFit();
    };
    const arm = () => {
      mql?.removeEventListener('change', onChange);
      mql = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
      mql.addEventListener('change', onChange);
    };
    arm();
    return () => mql?.removeEventListener('change', onChange);
  }, [scheduleFit]);

  // Mount the xterm instance once, for the lifetime of this component.
  //
  // Settings are passed at construction AND kept in sync by the effect below,
  // rather than listed in this effect's deps: re-creating the terminal on a
  // font change would drop the mirrored scrollback, and the remote only
  // repaints on a fresh attach.
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const term = new Terminal({
      convertEol: false,
      scrollback: 2000,
      disableStdin: false,
      fontSize: terminalFontSizeRef.current,
      fontFamily: terminalFontFamilyCss(terminalFontFamilyRef.current),
      cursorBlink: true,
      cursorStyle: terminalCursorStyleRef.current,
      theme: xtermThemeRef.current,
      minimumContrastRatio: minimumContrastRatioRef.current,
      // REQUIRED by the width model below. `Unicode11Addon.activate` reads
      // `term.unicode`, which xterm gates behind this flag and throws without
      // it — synchronously, inside a mount effect, where the nearest boundary
      // is the one wrapping the whole main area. One attached remote workspace
      // would take the entire local pane grid down with it.
      allowProposedApi: true,
      // #1437: same as a local pane — a writable mirror forwards the remote
      // app's mouse tracking, so Option+drag is the Mac user's only way to
      // select. installAltClickTrackingGuard below keeps Option+click from
      // typing arrow keys into that app.
      macOptionClickForcesSelection: true,
      // #1271: without this, OSC 8 links fall back to xterm's window.open()
      // of about:blank, which the window-open policy denies, so a confirmed
      // click did nothing. Same confirmation handler as a local pane, but the
      // destination came from a REMOTE PTY: never open it in a local browser
      // pane, and refuse loopback hosts outright, since `localhost` there
      // names the remote machine and here would aim requests at local
      // services.
      linkHandler: createOsc8LinkHandler(
        (_event, href) => { void window.electronAPI?.shell?.openExternal(href); },
        'remote',
        (href) => !isLoopbackHref(href),
      ),
    });
    // The width model, BEFORE open() — same order as the local pane.
    //
    // `terminalUnicode.ts` exists because two grids that must agree will drift
    // silently if each names its own addon: "the daemon wraps a row at a
    // different column than the screen does, and everything after it sits one
    // or more cells off." A mirror is exactly that situation — the remote
    // daemon computed the grid, this terminal re-renders it — and it was the
    // one terminal not going through the helper. On CJK text, where every
    // character is double-width, the drift is visible as torn, interleaved
    // rows rather than a subtle offset.
    // Registered BEFORE the addon and open(). If either throws, the cleanup
    // below still runs against a terminal this ref knows about, instead of
    // leaking the instance (DOM, listeners, buffers) on every mount attempt.
    termRef.current = term;
    applyUnicodeWidthModel(term);
    holdNewXtermReplies(term);
    term.open(container);

    // ---- Local editing conveniences (#895) --------------------------------
    //
    // Everything below acts on the LOCAL selection and the LOCAL clipboard, so
    // none of it is the remote app's business — which is why a mirror can have
    // it without becoming a second owner of anything. See mirrorInput.ts for
    // the chord table and for what is deliberately still forwarded raw.

    const isMac = window.electronAPI?.platform === 'darwin';

    /** Bytes straight to the remote pane, bypassing xterm's encoder.
     *  Read-only hosts are checked here as well as in the decision table: this
     *  is the only function that can reach `paneWrite`, so the gate belongs on
     *  it rather than only on its callers. */
    const writeToRemote = (data: string): void => {
      const id = attachIdRef.current;
      if (!id || readOnlyRef.current) return;
      window.electronAPI?.remote?.paneWrite(id, data);
    };

    // macOS only, and for the same reason useTerminal.ts registers it (see the
    // long note there): ⌘V arrives as an NSMenu key equivalent that
    // `preventDefault()` cannot suppress, so xterm's own native paste listener
    // would race the async clipboard read below and both would write. The
    // window keeps menu-bar Edit>Paste and synthetic paste events — which never
    // run the keydown handler — working through xterm's own pipeline.
    let lastPasteKeydownAt = 0;
    const NATIVE_PASTE_RACE_WINDOW_MS = 300;
    const blockNativePaste = (ev: Event): void => {
      if (Date.now() - lastPasteKeydownAt > NATIVE_PASTE_RACE_WINDOW_MS) return;
      ev.preventDefault();
      ev.stopPropagation();
    };
    if (isMac) container.addEventListener('paste', blockNativePaste, true);

    let disposed = false;
    sendFilesRef.current = (source) => {
      const host = hostLabelRef.current || translate('remote.hostFallback');
      const id = attachIdRef.current;
      const remote = window.electronAPI?.remote;
      if (readOnlyRef.current) return showRemoteSendNotice('read-only', host);
      if (!id) return showRemoteSendNotice('not-connected', host);
      if (!remote) return showRemoteSendNotice('failed', host);
      void (async () => {
        let src: RemoteSendSource = { kind: 'clipboard-image' };
        if (source !== 'clipboard-image') {
          const token = await source();
          if (!token) return showRemoteSendNotice('failed', host);
          src = { kind: 'drop', token };
        }
        const sent = await remote.paneSendFiles(id, src, { wsl: remotePaneRef.current?.wsl === true })
          .catch(() => ({ ok: false as const, reason: 'failed' as const }));
        if (!sent.ok) return showRemoteSendNotice(sent.reason, host);
        // The upload can take a while: type only into the pane it was meant
        // for, with the paste mode and the input grant it has now.
        if (disposed || attachIdRef.current !== id || readOnlyRef.current) return showRemoteSendNotice('pane-changed', host);
        const modes = (term as unknown as { modes?: { bracketedPasteMode?: boolean } }).modes;
        const data = modes?.bracketedPasteMode === true ? `\x1b[200~${sent.text}\x1b[201~` : sent.text;
        const wrote = await remote.paneWriteChecked(id, data).catch(() => ({ ok: false as const, reason: 'unknown' as const }));
        if (!wrote.ok) showRemoteSendNotice(`write-${wrote.reason}`, host);
      })();
    };
    const detachAltClickGuard = installAltClickTrackingGuard(container, term);

    // Auto-copy on selection, debounced exactly like a local pane's. Silent on
    // failure: the explicit Ctrl+C path surfaces its own error when retried.
    const autoCopy = createAutoSelectionCopy({
      write: (text) => window.clipboardAPI.writeText(toPlatformClipboardText(text, window.electronAPI?.platform)),
    });
    const selectionDisposable = term.onSelectionChange(() => {
      autoCopy.onSelection(term.getSelection());
    });

    // OSC 52 clipboard-write bridge, gated. With mouse tracking on (Claude Code
    // fullscreen, vim, tmux) a drag never becomes an xterm selection: the remote
    // app draws its own highlight and, on mouse-up, asks the terminal to copy by
    // emitting OSC 52. A local pane bridges that (useTerminal.ts); a mirror did
    // not, so xterm dropped the request and nothing — not auto-copy, not ⌘C,
    // not Ctrl+Shift+C, which all need an xterm selection — reached the local
    // clipboard. These bytes come from another machine, though, so a write is
    // honoured only right after a completed mouse drag in THIS mirror (see
    // createMirrorGestureTracker and shouldHonorMirrorClipboardWrite).
    // Keyboard input never opens the window, so a keyboard-driven yank in the
    // remote app is not honoured here. `repaintDepthRef` is the mirror's replay
    // mute: an attach/reconnect snapshot is stored output, and a write inside
    // it is an old copy, not a new one.
    //
    // Mouse events rather than pointer capture: capturing on the container
    // would retarget xterm's own drag events away from its screen element.
    // A lost mouseup is handled by disarming instead (see the tracker).
    const gestures = createMirrorGestureTracker();
    const onPressInside = (e: MouseEvent): void => {
      if (e.button === 0) gestures.pressInside(Date.now());
    };
    const onPressAnywhere = (e: MouseEvent): void => {
      if (!(e.target instanceof Node) || !container.contains(e.target)) gestures.cancel();
    };
    const onRelease = (): void => { gestures.release(Date.now()); };
    const onDisarm = (): void => { gestures.cancel(); };
    const onVisibility = (): void => { if (document.visibilityState === 'hidden') gestures.cancel(); };
    container.addEventListener('mousedown', onPressInside, true);
    window.addEventListener('mousedown', onPressAnywhere, true);
    window.addEventListener('mouseup', onRelease, true);
    window.addEventListener('pointercancel', onDisarm, true);
    window.addEventListener('blur', onDisarm);
    document.addEventListener('visibilitychange', onVisibility);
    // #1792: mouse / focus modes a killed TUI left armed are cleared once the
    // remote shell prints its prompt, so this mirror stops POSTing reports
    // into that shell. Same guard as the local panes (useTerminal).
    installShellPromptModeReset(term);
    const osc52Disposable = term.parser.registerOscHandler(52, createOsc52Handler({
      isReplaying: () => !shouldHonorMirrorClipboardWrite({
        now: Date.now(),
        lastGestureAt: gestures.completedAt(),
        replaying: repaintDepthRef.current > 0,
        readOnly: readOnlyRef.current === true,
        visible: typeof container.checkVisibility === 'function' ? container.checkVisibility() : container.isConnected,
      }),
      writeClipboard: (text) => {
        // One gesture, one write: a host cannot follow the user's copy with a
        // second, different payload inside the same window.
        gestures.consume();
        // Never silent: say which machine just set this one's clipboard.
        const label = hostLabelRef.current;
        showCopyToastText(label
          ? translate('remote.clipboardCopiedFrom', { host: label })
          : translate('remote.clipboardCopiedFromRemote'));
        // Fire-and-forget, as on a local pane: the app already showed its own
        // "copied" feedback and has no channel for a rejection.
        void window.clipboardAPI.writeText(toPlatformClipboardText(text, window.electronAPI?.platform)).catch(() => { /* size cap / lock — nothing to report */ });
      },
    }));

    // #1086/#1091 — xterm's own parser already extracts the OSC 0/2 payload
    // (icon title / window title); sanitize it exactly like PTYBridge does
    // for a local pane before handing it to the surface-title callback.
    const titleDisposable = term.onTitleChange((raw) => {
      const title = sanitizeTitle(raw);
      if (title) onTitleChangeRef.current?.(title);
    });

    term.attachCustomKeyEventHandler((ev) => {
      const pane = remotePaneRef.current;
      const decision = decideMirrorKeyWithRepeat(ev, {
        isMac,
        hasSelection: term.hasSelection(),
        readOnly: readOnlyRef.current === true,
        protocol: remoteKeyboardRef.current,
        hasCustomCtrlJBinding: useStore.getState().customKeybindings.some(
          (kb) => kb.key === 'Ctrl+J',
        ),
        // #1754: native Windows Codex on the host takes Alt+Enter as its
        // newline. The host's pane row says which OS, shell and agent; a host
        // that predates those fields leaves hostPlatform unknown, so no.
        altEnterNewline: wantsAltEnterNewline({
          hostPlatform: pane?.hostPlatform ?? null,
          isWsl: pane?.wsl,
          agentSlug: pane?.agentSlug,
          atPrompt: atPromptRef.current,
          codexEndedAt: codexEndedAtRef.current,
          graceMs: MIRROR_CODEX_END_GRACE_MS,
        }),
      });
      switch (decision.kind) {
        case 'pass':
          return true;
        case 'copy':
          // preventDefault like every other acting branch: returning false only
          // stops xterm, and the browser's own copy would still fire off any
          // DOM selection, racing this write for the clipboard.
          ev.preventDefault();
          void copySelectionWithFeedback(term, term.getSelection());
          return false;
        case 'write':
          ev.preventDefault();
          writeToRemote(decision.data);
          return false;
        case 'paste':
          ev.preventDefault();
          if (isMac) lastPasteKeydownAt = Date.now();
          void (async () => {
            const text = await window.clipboardAPI.readText();
            if (!text) {
              // An image alone is uploaded to the host and its path there typed.
              if (await window.clipboardAPI.hasImage?.()) sendFilesRef.current?.('clipboard-image');
              return;
            }
            // A local pane pastes an image as a temp file's PATH on THIS
            // machine, which resolves to nothing on the other end of an
            // attach: the image-only branch above uploads it instead.
            //
            // `modes` is the mirror's own parse of the remote app's DECSET
            // 2004, so bracketed paste is bracketed for the app that asked.
            const modes = (term as unknown as { modes?: { bracketedPasteMode?: boolean } }).modes;
            await pastePtyChunked((d) => writeToRemote(d), text, modes);
          })().catch(() => { /* clipboard unavailable — nothing to recover */ });
          return false;
        case 'swallow':
        default:
          ev.preventDefault();
          return false;
      }
    });

    // Painted on the BOX, not on the container xterm opened into. Once the fit
    // shrinks the grid below its cell, the container no longer covers the cell
    // and the letterbox margin would show `--bg-base` next to the terminal's
    // own background — two backgrounds in one pane.
    if (boxRef.current) boxRef.current.style.backgroundColor = xtermThemeRef.current.background ?? '';
    // Through the ref, so this effect can stay `[]`-keyed: re-running it would
    // dispose the terminal and drop everything the remote has already sent.
    scheduleFitRef.current();
    return () => {
      disposed = true;
      sendFilesRef.current = null;
      if (isMac) container.removeEventListener('paste', blockNativePaste, true);
      detachAltClickGuard();
      container.removeEventListener('mousedown', onPressInside, true);
      window.removeEventListener('mousedown', onPressAnywhere, true);
      window.removeEventListener('mouseup', onRelease, true);
      window.removeEventListener('pointercancel', onDisarm, true);
      window.removeEventListener('blur', onDisarm);
      document.removeEventListener('visibilitychange', onVisibility);
      osc52Disposable.dispose();
      selectionDisposable.dispose();
      titleDisposable.dispose();
      // Cancels a debounced write that would otherwise fire against a disposed
      // terminal's last selection.
      autoCopy.dispose();
      term.dispose();
      termRef.current = null;
    };
  }, []);

  // Apply visual settings at runtime without recreating the terminal, so
  // tweaking the font does not wipe what the remote has already sent. Mirrors
  // the local pane's own settings effect.
  //
  // `fontSize` is deliberately NOT assigned here. It has exactly one writer,
  // `runFit` — the user's setting reaches the terminal as the fit's upper
  // bound (`maxFontSizeRef`), not as a direct assignment. Two writers on one
  // field is how the fit would be undone: this effect re-runs on any settings
  // change and would put the full-size font back, re-overflowing the box.
  // Changing the setting still takes effect immediately, via the re-fit below.
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.fontFamily = terminalFontFamilyCss(terminalFontFamily);
    term.options.cursorStyle = terminalCursorStyle;
    term.options.theme = xtermTheme;
    term.options.minimumContrastRatio = minimumContrastRatio;
    if (boxRef.current) {
      boxRef.current.style.backgroundColor = xtermTheme.background ?? '';
    }
    // The font FAMILY changes cell metrics too, so this covers both inputs.
    scheduleFit();
  }, [terminalFontSize, terminalFontFamily, terminalCursorStyle, xtermTheme, minimumContrastRatio, scheduleFit]);

  // Subscribe/attach lifecycle keyed on attachId. Every onPaneMeta (fresh
  // attach OR reconnect) means "reset terminal, resize, repaint", never a
  // delta; a later geometry change comes through onPaneResize instead.
  useEffect(() => {
    if (!attachId) return;
    setExited(false);
    setDisconnected(false);
    setAuthRejected(false);
    // A fresh attachId is a different session (or a reconnect to the same
    // one) — either way, whatever this component last asked THAT session's
    // daemon to resize to says nothing about this one.
    resetRequestState();
    gridKnownRef.current = false;
    const remote = window.electronAPI?.remote;
    if (!remote) return;

    // #1754: a new attachId can be another session, so its stream starts
    // from nothing; the snapshot in its meta sets the prompt state again.
    atPromptRef.current = false;
    promptTailRef.current = '';
    codexEndedAtRef.current = null;
    // Follow this mirror's pane row. Once the host has dropped the stale Codex
    // slug the end-of-Codex latch has done its job, and a fresh detection arms
    // the mapping straight away; a slug that first reads `codex` at the prompt
    // is a Codex that already ended (noteCodexSlugChange). A row that is
    // missing (a stale host) says nothing about the slug, so it leaves the
    // latch alone.
    remotePaneRef.current = findRemotePane(useStore.getState(), hostIdRef.current, sessionIdRef.current);
    const offRemotePane = useStore.subscribe((state, prev) => {
      if (state.remoteWorkspaces === prev.remoteWorkspaces) return;
      const pane = findRemotePane(state, hostIdRef.current, sessionIdRef.current);
      const wasSlug = remotePaneRef.current?.agentSlug;
      remotePaneRef.current = pane;
      if (pane) {
        codexEndedAtRef.current = noteCodexSlugChange(
          codexEndedAtRef.current, wasSlug, pane.agentSlug, atPromptRef.current, Date.now(),
        );
      }
    });
    const offMeta = remote.onPaneMeta((e) => {
      if (e.attachId !== attachId) return;
      const term = termRef.current;
      if (!term) return;
      term.reset();
      // #1794: a new stream starts here; the prompt-mode guard forgets the old one.
      shellPromptModeResetFor(term)?.reset();
      applyConptyMode(term, e.windowsPty);
      term.resize(e.cols, e.rows);
      // A fresh attach or a reconnect: the grid is new information, so the box
      // gets one decision against it. (A grant arrives as onPaneResize, below,
      // and deliberately does not reset this.)
      gridKnownRef.current = true;
      resetRequestState();
      repaintDepthRef.current += 1;
      try {
        const snapshot = decodeBase64Bytes(e.snapshotB64);
        const snapshotText = latin1.decode(snapshot);
        // A re-attach replays the pane's screen, negotiation included — reset
        // first so a protocol the app turned off before we attached does not
        // survive as a stale `true`.
        remoteKeyboardRef.current = foldRemoteKeyboardState(INITIAL_REMOTE_KEYBOARD_STATE, snapshotText);
        // #1754: same reset for the prompt state. A snapshot that ends at the
        // prompt while the host still names Codex is a Codex that exited
        // before this attach, so it stamps the latch like a live prompt edge.
        const folded = foldAtPromptCarry(false, '', snapshotText);
        atPromptRef.current = folded.atPrompt;
        promptTailRef.current = folded.tail;
        codexEndedAtRef.current = noteCodexEndedByPrompt(
          codexEndedAtRef.current, false, folded.atPrompt, remotePaneRef.current?.agentSlug, Date.now(),
        );
        term.write(snapshot, () => {
          repaintDepthRef.current = Math.max(0, repaintDepthRef.current - 1);
        });
      } catch {
        // `write` can throw before it ever queues the callback (xterm's
        // WriteBuffer refuses past DISCARD_WATERMARK). Not decrementing here
        // would latch the gate for the rest of the pane's life and silently
        // swallow every keystroke — a far worse outcome than a lost repaint,
        // which the next attach or reconnect replaces anyway.
        repaintDepthRef.current = Math.max(0, repaintDepthRef.current - 1);
      }
      // New grid, new natural size. No debounce — a meta is a discrete event,
      // and waiting would leave the pre-fit (cropped) frame on screen.
      scheduleFitRef.current();
    });
    // A resize on the machine that owns the pane. Geometry only: no reset and
    // no repaint, so the mirrored scrollback and the user's scroll position
    // survive someone dragging a divider on the other machine. The remote app
    // repaints itself on SIGWINCH; those bytes arrive through onPaneData.
    const offResize = remote.onPaneResize((e) => {
      if (e.attachId !== attachId) return;
      const term = termRef.current;
      const before = term ? `${term.cols}x${term.rows}` : '';
      if (term) applyConptyMode(term, e.windowsPty);
      term?.resize(e.cols, e.rows);
      const grid = `${e.cols}x${e.rows}`;
      // A missed meta (a viewer that joined late) must not block requests
      // until the next reconnect: any geometry from the remote is the grid.
      if (!gridKnownRef.current) {
        gridKnownRef.current = true;
      } else if (grid !== before && !echoGridsRef.current.has(grid)) {
        noteExternalResizeRef.current();
      }
      scheduleFitRef.current();
    });
    const offData = remote.onPaneData((e) => {
      if (e.attachId !== attachId) return;
      const term = termRef.current;
      if (!term) return;
      const data = decodeBase64Bytes(e.dataB64);
      // Watch the remote's own output for a keyboard-protocol negotiation, the
      // same way the paste path reads xterm's parse of DECSET 2004. xterm
      // exposes nothing for this one, and without it the mirror cannot tell an
      // app that wants CSI-u from one that would read it as Escape + garbage.
      const text = latin1.decode(data);
      remoteKeyboardRef.current = foldRemoteKeyboardState(remoteKeyboardRef.current, text);
      // #1754: the prompt marker ends the Codex mapping at once; the host's
      // slug only drops on its next pane-list poll.
      const wasAtPrompt = atPromptRef.current;
      const folded = foldAtPromptCarry(wasAtPrompt, promptTailRef.current, text);
      atPromptRef.current = folded.atPrompt;
      promptTailRef.current = folded.tail;
      codexEndedAtRef.current = noteCodexEndedByPrompt(
        codexEndedAtRef.current,
        wasAtPrompt,
        folded.atPrompt,
        remotePaneRef.current?.agentSlug,
        Date.now(),
      );
      term.write(data);
    });
    const offExit = remote.onPaneExit((e) => {
      if (e.attachId !== attachId) return;
      setExited(true);
    });
    const offError = remote.onPaneError((e) => {
      if (e.attachId !== attachId) return;
      if (e.reason === 'auth-rejected') {
        readOnlyRef.current = true; // before the re-render: the next key is already swallowed
        setAuthRejected(true);
        if (hostIdRef.current) useStore.getState().setRemoteHostAuthRejected(hostIdRef.current, true);
      } else if (e.reason === 'insecure-transport') {
        readOnlyRef.current = true;
        setInsecure(true);
        if (hostIdRef.current) useStore.getState().setRemoteHostInsecure(hostIdRef.current, true);
      } else {
        setDisconnected(true);
      }
    });
    // Answers xterm generates BY ITSELF to device queries in the output come
    // out of the same `onData` as the user's keystrokes. A mirror must never
    // send them: the machine that owns the pane has its own terminal, that one
    // is the authoritative responder, and a second answer is a line of garbage
    // typed into a live remote shell. (HeadlessSnapshot avoids the problem by
    // never wiring `onData` — a mirror cannot, it also carries real typing.)
    // That holds for live output too (the remote app sends `ESC[6n`
    // mid-session), not just a replay. `gateUserInput` tells the two apart by
    // xterm's own user-input signal, not by shape: a modified F3 is byte for
    // byte a cursor report.
    const userInput = termRef.current
      ? gateUserInput(termRef.current as unknown as UserInputTerminal, (data) => {
        if (readOnlyRef.current) return; // read-only host — swallow locally, don't POST a write that'll be rejected
        if (repaintDepthRef.current > 0) return;
        // #1794: reports of leaked modes whose reset has not applied yet.
        if (termRef.current && shellPromptModeResetFor(termRef.current)?.dropsReport(data)) return;
        remote.paneWrite(attachId, data);
      })
      : null;
    const dataDisposable = userInput ? termRef.current?.onData(userInput) : undefined;

    return () => {
      offMeta();
      offResize();
      offData();
      offExit();
      offRemotePane();
      offError();
      dataDisposable?.dispose();
      userInput?.dispose();
      remote.paneDetach(attachId).catch(() => { /* best-effort teardown — nothing for the caller to act on */ });
    };
  }, [attachId]);

  return (
    // `overflow-hidden` is the last line of defence, NOT the fit. Geometry has a
    // single owner, the remote daemon, so a remote pane with more rows than this
    // cell can show renders an element taller than its box; with nothing
    // clipping it, the overflow painted over the composer and the sidebar.
    //
    // Clipping alone was still wrong — it turned the overflow into a top-left
    // crop, and a TUI keeps its input box on the last rows, so the crop removed
    // exactly the prompt the user was typing into. `runFit` shrinks the font
    // until the grid fits; what remains here absorbs the sub-cell residue and
    // the single frame between a remote resize and the fit that answers it.
    <div ref={boxRef} className={`relative w-full h-full min-h-0 min-w-0 ${fixedFont ? 'overflow-auto' : 'overflow-hidden'}`} data-mirror-fixed-font={fixedFont || undefined}>
      <div ref={containerRef} className={`absolute inset-0 ${fixedFont ? 'overflow-visible' : 'overflow-hidden'}`} />
      {error && !insecureTransport && (
        <div
          className="absolute inset-0 flex items-center justify-center text-[11px] font-mono px-2 text-center"
          style={{ color: 'var(--accent-red)', background: 'var(--bg-base)' }}
        >
          {error}
        </div>
      )}
      {exited && (
        <div
          className="absolute bottom-0 left-0 right-0 px-2 py-1 text-[10px] font-mono"
          style={{ color: 'var(--text-muted)', background: 'var(--bg-overlay-scrim, rgba(0, 0, 0, 0.55))' }}
        >
          {t('remote.exited')}
        </div>
      )}
      {disconnected && (
        <div
          className="absolute bottom-0 left-0 right-0 px-2 py-1 text-[10px] font-mono"
          style={{ color: 'var(--accent-red)', background: 'var(--bg-overlay-scrim, rgba(0, 0, 0, 0.55))' }}
        >
          {t('remote.disconnected')}
        </div>
      )}
      {(authRejected || insecure || insecureTransport) && (
        <div
          role="alert"
          className="absolute bottom-0 left-0 right-0 px-2 py-1 text-[10px] font-mono"
          style={{ color: 'var(--accent-red)', background: 'var(--bg-overlay-scrim, rgba(0, 0, 0, 0.55))' }}
        >
          {insecure || insecureTransport
            ? t('remote.insecureHost', { host: hostLabel || t('remote.hostFallback') })
            : t('remote.authRejected', { host: hostLabel || t('remote.hostFallback') })}
        </div>
      )}
    </div>
  );
}
