import { createOsc8LinkHandler } from '../terminal/osc8LinkHandler';
import { useEffect, useLayoutEffect, useRef, useCallback, useState, useMemo } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { FixedGeometryFitAddon, type FixedGeometry } from '../terminal/fixedGeometryFit';
import { WebglAddon } from '@xterm/addon-webgl';
import { preloadSharedWebgl, sharedWebglAddonClassFor } from '../terminal/sharedWebgl/load';
import { holdWongtty, isWongttyTerminal, loadedWongtty } from '../terminal/wongtty/load';
import { ensureEngineController, failEngine, type TerminalEngine } from '../terminal/wongtty/engineController';
import { createEngineDeferral } from '../terminal/wongtty/engineDeferral';
import { serializeForTransplant } from '../terminal/wongtty/transplant';
import { SearchAddon } from '@xterm/addon-search';
import { applyUnicodeWidthModel } from '../../shared/terminalUnicode';
import { isSafeGeometry } from '../../shared/terminalGeometry';
import { isPrefixTrigger, resolveShortcut } from '../../shared/keymap';
import { mentionKeyClaim } from '../utils/agentMention';
import { activeShortcutBindings, defaultShortcutBindings, shortcutPressGuard } from '../utils/shortcutBindings';
import { isPcRailAction, pcRailClaimsKey } from '../components/PcRail/pcRailModel';
import { xtermWindowsPty } from '../../shared/conptyWindows';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { useStore } from '../stores';
import { claimsBookmarkKey, keepAcrossRepaint as keepBookmarksAcrossRepaint } from '../components/Terminal/scrollbackBookmarks';
import { t } from '../i18n';
import { noticeMissingCwd } from './missingCwdNotice';
import { XTERM_THEMES, extractXtermColors, type ThemeId, type BuiltinThemeId } from '../themes';
import { resolveMinimumContrastRatio } from '../tailwindPalette';
import { isDaemonModeActive } from '../daemon/daemonMode';
import { notePaneUserInput } from '../daemon/daemonLinkNotice';
import { pastePtyChunked, chunkOnDataIfNeeded } from '../utils/clipboardChunk';
import { pasteClipboardImage } from '../utils/imagePaste';
import { openTerminalUrl } from '../utils/browserPaneActions';
import { runCopyWithFeedback } from '../utils/copyWithFeedback';
import { claimFit } from '../utils/fitGuard';
import { createFitScheduler, fitsHeld } from '../utils/layoutTransitionGate';
import { installAltClickTrackingGuard } from '../utils/altClickUnderMouseTracking';
import { createMouseOwnedHint } from '../utils/mouseOwnedHint';
import { agentSelectsOnDrag, installPlainDragSelect, installWheelClearsSelectionHint, mouseOwnedHintApplies } from '../utils/plainDragSelect';
import { resizeOrderFor, runOrderedFit, type CancelOrderedFit } from '../utils/resizeOrder';
import { createAutoSelectionCopy } from '../utils/autoSelectionCopy';
import { resolveCopyText, startCopy } from '../utils/cleanCopyResolve';
import { createOsc52Handler } from '../utils/osc52Clipboard';
import {
  createReplayMute, getTerminalReplayMute, disposeTerminalReplayMute,
  isReplayMuted, beginReplayWrite,
  type ReplayMute,
} from '../terminal/replayMute';
import { terminalFontFamilyCss } from '../utils/terminalFont';
import { createPathLinkProvider, type PathLocation } from '../terminal/pathLinkProvider';
import { openTerminalFileLink, type OpenFailure } from '../terminal/openTerminalFileLink';
import { noteTypedInto } from '../terminal/terminalTyping';
import { createHardWrappedLinkProvider } from '../terminal/hardWrappedLinkProvider';
import { resolveNewlineKeyByte, wantsAltEnterNewline, foldAtPromptCarry, noteCodexEndedByPrompt, clearCodexEndedOnSlug } from '../terminal/newlineKeys';
import { resolveMacLineDeleteByte } from '../terminal/macLineDeleteKey';
import { isWslShell } from '../../shared/imagePaste';
import { encodeEscape, isBareEscape } from '../terminal/escapeKeys';
import { resolveCtrlAltLetterBytes, resolveCtrlLetterByte } from '../terminal/ctrlLetterKeys';
import { KITTY_FLAGS_RESET, UnpairedReleaseFilter, imeKeyLeaksUnderKitty, installKittyPromptReset, kittyCtrlLetter, kittyKeyboardForHost, resetXtermKitty, xtermEncodesKey, xtermKittyFlags, type KittyHost } from '../terminal/kittyKeyboard';
import { isComposeChord, composeOwnerHost, TERMINAL_PTY_ATTR, COMPOSE_OWNER_ATTR } from '../terminal/composeChord';
import { foldRemoteKeyboardState, INITIAL_REMOTE_KEYBOARD_STATE, type RemoteKeyboardState } from '../components/Remote/keyboardProtocol';
import { attachImeAnchor } from '../terminal/imeAnchor';
import { attachImeResidueGuard } from '../terminal/imeResidueGuard';
import { followScreenReader, syncScreenReaderMode } from '../terminal/screenReaderMode';
import { screenReaderOn, subscribeScreenReader } from '../utils/screenReader';
import { attachImeStormGuard } from '../terminal/imeStormGuard';
import { attachCompositionCommitGate } from '../terminal/compositionCommitGate';
import { webglContextPool } from '../terminal/webglContextPool';
import { teardownWebglAddon } from '../terminal/webglTeardown';
import { WEBGL_UPGRADE_HIDE_MAX_MS, webglUpgradeQueue } from '../terminal/webglUpgradeQueue';
import { syncInlineImages } from '../terminal/inlineImages';
import { forceCharSizeMeasure, onCharSizeChange } from '../terminal/charSizeRefit';
import { createFirstResizeGate, primaryFontLoaded, FIRST_RESIZE_GATE_BOUND_MS, type FirstResizeGate } from '../terminal/firstResizeGate';
import { createGlyphRepaintScheduler, type GlyphRepaintScheduler } from '../terminal/glyphRepaint';
import { atlasGuard } from '../terminal/atlasGuard';
import { decideViewerVisibility } from '../terminal/viewerVisibility';
import { useWindowDisplayed, windowDisplayedStore } from './useWindowDisplayed';
import { deliverCounted, forgetOutput, outputParsed, outputWritten, settleAllOutput, settleOutput, startOutputFlow, trackOutput } from '../terminal/outputFlow';
import { createDeadInputWatchdog, describeDeclinedKey, readXtermCompositionState } from '../terminal/deadInputWatchdog';
import { formatModifiers, modifiersOf, sharedModifierPressTracker } from '../terminal/modifierPressTracker';
import { createStaleMetaNotice, resolveStaleMetaText } from '../terminal/staleMetaKey';
import { awaitParseBarrier } from '../terminal/parseBarrier';
import { afterRevealCatchup, afterShownToRenderer } from '../terminal/revealCatchup';
import { STALE_REPLAY_INPUT_MODE_RESETS, STALE_REPLAY_ALIVE_SHELL_RESETS, STALE_REPLAY_DISPLAY_RESETS, staleReplayResetLevel } from '../../shared/terminal/staleReplayModeReset';
import { installShellPromptModeReset, shellPromptModeResetFor } from '../../shared/terminal/shellPromptModeReset';
import { holdNewXtermReplies } from '../../shared/terminal/replyParity';
import { markUserInput, type UserInputTerminal } from '../../shared/terminal/userInputGate';
import { ATTACH_SNAPSHOT_MIN_BYTES } from '../../shared/terminal/attachSnapshot';
import { paneForegroundProbe } from '../terminal/paneForegroundProbe';
import { attachAltScreenWheel, PAGE_SCROLL_AGENTS } from '../terminal/altScreenWheel';
import { attachScrollbarVisibility } from '../terminal/scrollbarVisibility';
import { RestingCursorGuard } from '../terminal/restingCursor';
import { IncompleteEscapeSplitter, splitIncompleteEscape } from '../../shared/incompleteEscape';
import { restoreSeam } from '../../shared/restoreSeam';
import { InterruptKeystrokeDetector } from '../../shared/hooks/interruptKeystroke';
import {
  writeTerminalOutput,
  flushTerminalOutput,
  noteTerminalInput,
  discardTerminalOutput,
  isTerminalDirty,
  markTerminalDirty,
  markTerminalClean,
  getQueuedCharCount,
  promoteTerminalToPriorityDrain,
  rebindTerminalOutputWriter,
  noteTerminalDirectWrite,
  releaseCappedTerminalOutput,
} from '../terminal/terminalOutputScheduler';
import { reconnectPtyWithRetry as reconnectPtyWithRetryImpl, type ReconnectSettleInfo } from './reconnectPtyWithRetry';
import { resumesOnStart, type ResumeHint } from '../stores/selectors/surfaceShown';
import { resumeOnStartFor } from '../stores/selectors/resumeOnStart';
import { awaitsReconcile, requestReconcile } from './reconcileRequest';
import { adoptTerminal, parkTerminal, restoreParkedViewport, type ParkedTerminal } from '../terminal/terminalPark';
import { toPlatformClipboardText } from '../../shared/clipboardText';
import { captureColdFrame, clearPersistedColdFrames, coldFrameFits, dropColdFrame, persistColdFrames, splitTrailingEscape, takeColdFrame, WarmFrameSwap, COLD_FRAME_MAX_ENTRIES, FULL_RESET, REPAINT_BEGIN, REPAINT_END, type ColdFrame } from '../terminal/coldFrame';
import { botsTerminalToggle } from '../components/Bots/botsTerminalKey';

// One detector for every pane in this renderer: the ESC-pair state is keyed by
// ptyId, and a per-mount instance would lose a double-tap split across a remount.
const interruptKeystrokes = new InterruptKeystrokeDetector();
// One per window: the stale Meta it reports is window-wide key state (#1950).
const staleMetaNotice = createStaleMetaNotice();

// #1228 review — keyboard-protocol state parked with the Terminal instance so
// a restructure-driven unmount/remount (park → adopt, #1002) keeps the
// negotiation a live TUI armed. Keyed weakly: final disposal drops it.
const parkedKeyboardByTerminal = new WeakMap<Terminal, RemoteKeyboardState>();

// Module-level terminal registry for scrollback persistence
const terminalRegistry = new Map<string, Terminal>();
export { terminalRegistry };

// When each pane was last revealed (epoch ms), so a save serializes only the
// terminals the cache can keep instead of every live one.
const lastShownAt = new Map<string, number>();

/** Save the screens of the most recently shown live terminals with the
 *  cold-frame cache, for the next start (coldFrame.ts; read back at startup by
 *  AppLayout). Daemon mode only: a local PTY does not survive the restart.
 *  With "Restore on launch" off nothing is written, and stored frames go. */
export function persistColdFramesNow(): void {
  if (useStore.getState().scrollbackRestoreEnabled === false) {
    clearPersistedColdFrames();
    return;
  }
  if (!isDaemonModeActive()) return;
  // Least recently shown first: persistColdFrames keeps the last entries.
  const live = [...terminalRegistry]
    .sort(([a], [b]) => (lastShownAt.get(a) ?? 0) - (lastShownAt.get(b) ?? 0))
    .slice(-COLD_FRAME_MAX_ENTRIES);
  persistColdFrames(live);
}

/** Save on quit and every minute (for an exit that skips beforeunload: an
 *  installer update, a crash), and drop the stored frames as soon as
 *  "Restore on launch" is turned off. Returns the teardown. */
export function watchColdFramePersistence(): () => void {
  window.addEventListener('beforeunload', persistColdFramesNow);
  const id = window.setInterval(persistColdFramesNow, 60_000);
  const unsubscribe = useStore.subscribe((state, prev) => {
    if (prev.scrollbackRestoreEnabled !== false && state.scrollbackRestoreEnabled === false) {
      clearPersistedColdFrames();
    }
  });
  return () => {
    window.removeEventListener('beforeunload', persistColdFramesNow);
    window.clearInterval(id);
    unsubscribe();
  };
}

// Registration push channel. Restored terminals register only after their
// async scrollback load completes — often far beyond useActivePaneFocus's
// 10-frame retry window during a session-restore boot — so polling alone
// leaves DOM focus on <body> until the user switches panes. Subscribers get
// the ptyId the moment registerTerminal runs.
const terminalRegistrationListeners = new Set<(ptyId: string) => void>();
export function onTerminalRegistered(listener: (ptyId: string) => void): () => void {
  terminalRegistrationListeners.add(listener);
  return () => terminalRegistrationListeners.delete(listener);
}
// #1694: ptyId → whether the pane's shell enters WSL, from the pty list's
// `shell` (the same predicate the clipboard route uses, #1196). Learned once
// per pane on a Windows host; a pane missing here counts as WSL, which keeps
// the old newline bytes. Requests queue behind each other, and one that finds
// its pane already learned (a restore mounts many at once) asks nothing.
const wslByPtyId = new Map<string, boolean>();
let ptyShellsQueue: Promise<void> = Promise.resolve();
/** A failed lookup is retried, so one transient error doesn't leave a pane unknown. */
const PTY_SHELLS_RETRY_MS = [1_000, 3_000, 10_000];
function learnPtyShells(ptyId: string, attempt = 0): void {
  if (wslByPtyId.has(ptyId)) return;
  ptyShellsQueue = ptyShellsQueue
    .then(async () => {
      if (wslByPtyId.has(ptyId)) return;
      for (const s of await window.electronAPI.pty.list()) {
        wslByPtyId.set(s.id, isWslShell(s.shell));
      }
    })
    .catch(() => {
      const delay = PTY_SHELLS_RETRY_MS[attempt];
      if (delay !== undefined) window.setTimeout(() => learnPtyShells(ptyId, attempt + 1), delay);
    });
}

function registerTerminal(ptyId: string, terminal: Terminal): void {
  terminalRegistry.set(ptyId, terminal);
  for (const listener of [...terminalRegistrationListeners]) listener(ptyId);
}

// === P0-3: single-dispatch PTY event fan-out ================================
// Each mounted terminal used to register its own GLOBAL pty.onData / onExit /
// onFlushComplete IPC listener, so every event ran O(N panes) callbacks each
// doing an `id === ptyId` compare. One module-level IPC listener per channel
// plus a per-ptyId registration Set makes dispatch O(1) in pane count.
// A Set (not a single slot) because a fast unmount→remount briefly runs two
// instances on one ptyId (see the webglTokenSeq note below) — instance A's
// late cleanup must remove only its OWN handler, never instance B's.
type PtyEventDispatcher<T> = {
  register: (ptyId: string, handler: (payload: T) => void) => () => void;
  reset: () => void;
};
// Exported for unit tests (dual-mount overlap ordering); production code uses
// only the three module-level instances below.
export function createPtyDispatcher<T>(
  attach: (cb: (id: string, payload: T) => void) => () => void,
): PtyEventDispatcher<T> {
  const handlers = new Map<string, Set<(payload: T) => void>>();
  let detach: (() => void) | null = null;
  // Built here, not inside register(): the attached listener lives as long as
  // the page, and a closure keeps its whole enclosing scope. Made inside
  // register(), it kept the first registrant's handler, and the terminal that
  // handler closes over, alive after that terminal was disposed.
  const dispatch = (id: string, payload: T): void => {
    const set = handlers.get(id);
    if (!set) return;
    for (const h of [...set]) h(payload);
  };
  return {
    register(ptyId, handler) {
      if (!detach) {
        // Lazy attach: window.electronAPI is only touched at first use so the
        // module can be imported in non-preload test environments.
        detach = attach(dispatch);
      }
      let set = handlers.get(ptyId);
      if (!set) { set = new Set(); handlers.set(ptyId, set); }
      set.add(handler);
      return () => {
        const s = handlers.get(ptyId);
        if (!s || !s.delete(handler)) {
          // Guarded removal declined (already gone / foreign registration) —
          // log once per occurrence: this is the dual-mount overlap window.
          console.log(`[useTerminal] dispatcher: stale unsubscribe ignored ptyId=${ptyId}`);
          return;
        }
        if (s.size === 0) handlers.delete(ptyId);
      };
    },
    reset() {
      handlers.clear();
      if (detach) { detach(); detach = null; }
    },
  };
}
interface PtyDataPayload {
  data: string;
  replay: boolean;
}

const ptyDataDispatcher = createPtyDispatcher<PtyDataPayload>((dispatch) => {
  // Live output is counted, so a program that outruns its pane is held back.
  const cb = (ptyId: string, payload: PtyDataPayload): void => {
    if (payload.replay) dispatch(ptyId, payload);
    else deliverCounted(ptyId, payload.data.length, () => dispatch(ptyId, payload));
  };
  startOutputFlow(window.electronAPI.pty.ackOutput);
  const offShown = onWindowHidden(settleAllOutput);
  const offData = window.electronAPI.pty.onData((ptyId, data, replay) => cb(ptyId, {
    data,
    replay: replay === true,
  }));
  return () => { offData(); offShown(); };
});

/** Nobody can see the window: Chromium slows its timers to one a second, so a
 *  pane "on screen" there parses at a trickle. */
function windowShown(): boolean {
  return windowDisplayedStore.get() && (typeof document === 'undefined' || document.visibilityState !== 'hidden');
}
function onWindowHidden(fn: () => void): () => void {
  const check = (): void => { if (!windowShown()) fn(); };
  const offDisplayed = windowDisplayedStore.subscribe(check);
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', check);
  return () => {
    offDisplayed();
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', check);
  };
}
const ptyExitDispatcher = createPtyDispatcher<number>((cb) =>
  window.electronAPI.pty.onExit((ptyId, exitCode) => {
    // An exited PTY is never reattached, so its cold frame (if its pane was
    // unmounted) would only ever paint a dead screen. Dropped here because a
    // parked pane has no per-mount exit listener left to do it.
    lastShownAt.delete(ptyId);
    forgetOutput(ptyId);
    dropColdFrame(ptyId);
    cb(ptyId, exitCode);
  }));
const ptyFlushDispatcher = createPtyDispatcher<number>((cb) =>
  window.electronAPI.pty.onFlushComplete(cb));
interface PtyRestartedPayload { ptyId: string; restartCount: number; exitCode: number | null }
const ptyRestartedDispatcher = createPtyDispatcher<PtyRestartedPayload>((cb) =>
  window.electronAPI.pty.onRestarted((payload) => cb(payload.ptyId, payload)));
// Optional: the browser terminal's bridge (renderer/web) and a stale preload
// have no main to re-flush on its own.
const NO_SUBSCRIPTION = (): void => undefined;
const ptyResyncStartingDispatcher = createPtyDispatcher<null>((cb) =>
  window.electronAPI.pty.onResyncStarting?.((ptyId) => cb(ptyId, null)) ?? NO_SUBSCRIPTION);
const ptyResyncFailedDispatcher = createPtyDispatcher<string>((cb) =>
  window.electronAPI.pty.onResyncFailed?.((ptyId, code) => cb(ptyId, code)) ?? NO_SUBSCRIPTION);
// `daemon:connected` carries no ptyId: every terminal registers under one key,
// so the renderer holds ONE IPC listener for it however many panes are open
// (a listener per terminal tripped MaxListenersExceededWarning past ten).
const DAEMON_CONNECTED_KEY = '*';
const daemonConnectedDispatcher = createPtyDispatcher<null>((cb) =>
  window.electronAPI.daemon.onConnected(() => cb(DAEMON_CONNECTED_KEY, null)));
/** Run `fn` on every `daemon:connected`; returns the unsubscribe. */
export function onDaemonConnected(fn: () => void): () => void {
  return daemonConnectedDispatcher.register(DAEMON_CONNECTED_KEY, () => fn());
}
/** Test seam: detach the global IPC listeners and drop all registrations so
 *  per-test electronAPI mocks don't leak across cases. */
export function __resetPtyDispatchersForTests(): void {
  ptyDataDispatcher.reset();
  ptyExitDispatcher.reset();
  ptyFlushDispatcher.reset();
  ptyRestartedDispatcher.reset();
  ptyResyncStartingDispatcher.reset();
  ptyResyncFailedDispatcher.reset();
  daemonConnectedDispatcher.reset();
}

// === #582: terminal mouse-drag dispose guard =================================
// xterm's CoreMouseService registers document-level `mouseup`/`mousemove`
// listeners dynamically on mousedown (so a selection/mouse-tracking drag can
// be released outside the terminal element). On Terminal.dispose(), xterm
// nullifies `_renderService` before removing those document listeners. If a
// mouseup fires in that gap — which happens during remount churn (workspace
// switch, StrictMode double-mount) — getMouseReportCoords reads
// `_renderService.dimensions` on a half-torn-down instance and throws an
// uncaught TypeError. We track active drags on any `.xterm` element so the
// cleanup path can defer `terminal.dispose()` until the drag completes,
// closing the race window without patching xterm internals.
//
// Reported upstream as xtermjs/xterm.js#6070. In 6.0.0 (what we bundle) those
// document listeners are attached on mousedown and removed only from inside
// the mouseup handler, so a dispose mid-drag orphans them; xterm master has
// since made them disposables (xtermjs/xterm.js#6019), which should fix it at
// the source. Once that ships and we upgrade, this whole guard — including
// disposeWhenDragEnds below and its tests — can be deleted.
let _terminalDragActive = false;
let _dragListenersInstalled = false;
let _syntheticMouseUp = false;
function _ensureDragListeners(): void {
  if (_dragListenersInstalled || typeof document === 'undefined') return;
  _dragListenersInstalled = true;
  // Capture-phase: fire before xterm's own listeners so the flag is accurate.
  document.addEventListener('mousedown', (e: Event) => {
    const target = e.target;
    if (target instanceof Element && target.closest('.xterm')) {
      _terminalDragActive = true;
    }
  }, true);
  // Only a real document `mouseup` disarms xterm: that is the one handler
  // that calls removeEventListener on its own document listeners. So the flag
  // tracks "xterm's listeners are still armed", not "a button is still down" —
  // the two diverge, and the dispose hazard follows the former.
  //
  // A `window.blur` clear used to sit here. It cleared on Alt+Tab or a click
  // into another window — but the button is still held then and xterm is still
  // armed, so it un-guarded exactly the case the guard exists for: dispose ran
  // immediately and a `mouseup` delivered afterwards (mouse capture survives
  // blur) hit the half-torn-down instance.
  document.addEventListener('mouseup', () => { _terminalDragActive = false; }, true);
  // Release we never saw: the button came up outside the window, so no mouseup
  // reached the document and xterm is still armed even though nothing is held.
  // Clearing the flag here would repeat the blur mistake in a subtler way
  // (dispose proceeds, xterm's stale listener throws on the next mouseup
  // anywhere). Instead, hand xterm the mouseup it is waiting for while the
  // terminal is still alive: its handler tears down its own document
  // listeners, our capture listener above clears the flag, and the release
  // report the PTY gets is one the user actually performed. The synthetic
  // event carries the current pointer position so the report coordinates are
  // real, and `_syntheticMouseUp` keeps a re-entrant mousemove from looping.
  document.addEventListener('mousemove', (e: Event) => {
    const ev = e as MouseEvent;
    if (ev.buttons !== 0 || !_terminalDragActive || _syntheticMouseUp) return;
    _syntheticMouseUp = true;
    try {
      document.dispatchEvent(new MouseEvent('mouseup', {
        bubbles: true,
        cancelable: true,
        button: 0,
        buttons: 0,
        clientX: ev.clientX,
        clientY: ev.clientY
      }));
    } finally {
      _syntheticMouseUp = false;
      // Belt and braces: if nothing consumed the synthetic event, do not stay
      // armed forever on the strength of a release that already happened.
      _terminalDragActive = false;
    }
  }, true);
}
/**
 * Returns true while xterm's document-level mouse listeners are still armed —
 * i.e. a drag started on a terminal and xterm has not seen its `mouseup` yet.
 */
export function isTerminalDragActive(): boolean {
  _ensureDragListeners();
  return _terminalDragActive;
}
/** Test seam: reset the drag flag between test cases. */
export function __resetTerminalDragForTests(): void {
  _terminalDragActive = false;
  _dragListenersInstalled = false;
  _syntheticMouseUp = false;
}

export interface DeferredDisposeOptions {
  /** Re-check cadence while a drag is still active. */
  intervalMs?: number;
  /** How many re-checks before the leak guard forces disposal. */
  maxWaits?: number;
  /** Called instead of the default warning when disposal is forced. */
  onForce?: (waitedMs: number) => void;
}

/**
 * #582: dispose a terminal as soon as it is safe — immediately when no mouse
 * drag is in flight, otherwise once the drag releases.
 *
 * Extracted from the unmount cleanup so the defer/force paths are unit
 * testable (the cleanup closure itself needs a mounted hook to reach).
 *
 * The `mouseup` listener is deliberately bubble-phase: xterm's own
 * document-level handler was registered first and in the same phase, so it
 * runs (against a still-live terminal) before this disposal fires.
 *
 * Forcing disposal while a drag is genuinely still active reopens the very
 * race this guards, so it is a last-resort leak guard for a button that never
 * reports release — and it warns, so a recurrence of the #582 TypeError is
 * traceable to this path instead of looking like a fresh regression.
 */
export function disposeWhenDragEnds(dispose: () => void, opts: DeferredDisposeOptions = {}): void {
  const intervalMs = opts.intervalMs ?? 2000;
  const maxWaits = opts.maxWaits ?? 15;
  const onForce = opts.onForce ?? ((waitedMs: number) => {
    console.warn(`[useTerminal] #582: forcing terminal dispose after ${waitedMs}ms with a mouse drag still active — the xterm dispose race can recur on this path.`);
  });

  let done = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let onMouseUp: (() => void) | null = null;
  let waits = 0;

  const finish = (forced: boolean): void => {
    if (done) return;
    done = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (onMouseUp) {
      document.removeEventListener('mouseup', onMouseUp);
      onMouseUp = null;
    }
    if (forced) onForce(waits * intervalMs);
    try { dispose(); } catch { /* already disposed */ }
  };

  if (!isTerminalDragActive()) {
    finish(false);
    return;
  }

  onMouseUp = () => finish(false);
  document.addEventListener('mouseup', onMouseUp);

  const schedule = (): void => {
    timer = setTimeout(() => {
      if (done) return;
      waits++;
      if (!isTerminalDragActive()) {
        finish(false);
      } else if (waits >= maxWaits) {
        finish(true);
      } else {
        schedule();
      }
    }, intervalMs);
  };
  schedule();
}

// === P0-5: per-pane freshness state for the UI ==============================
// 'syncing'  — a daemon resync is in flight (reveal/read of a dirty pane).
// 'stale'    — a resync degraded; the screen may be missing output until the
//              cooldown expires and a later reveal/read retries.
// null       — fresh/normal.
export type PaneSyncUiState = 'syncing' | 'stale' | null;
const paneSyncUiStates = new Map<string, PaneSyncUiState>();
const paneSyncUiListeners = new Map<string, Set<(s: PaneSyncUiState) => void>>();
function setPaneSyncUi(ptyId: string, state: PaneSyncUiState): void {
  if (!ptyId) return;
  if ((paneSyncUiStates.get(ptyId) ?? null) === state) return;
  if (state === null) paneSyncUiStates.delete(ptyId); else paneSyncUiStates.set(ptyId, state);
  const set = paneSyncUiListeners.get(ptyId);
  if (set) for (const l of [...set]) l(state);
}
export function getPaneSyncUi(ptyId: string): PaneSyncUiState {
  return paneSyncUiStates.get(ptyId) ?? null;
}
export function subscribePaneSyncUi(ptyId: string, listener: (s: PaneSyncUiState) => void): () => void {
  let set = paneSyncUiListeners.get(ptyId);
  if (!set) { set = new Set(); paneSyncUiListeners.set(ptyId, set); }
  set.add(listener);
  return () => {
    const s = paneSyncUiListeners.get(ptyId);
    if (!s) return;
    s.delete(listener);
    if (s.size === 0) paneSyncUiListeners.delete(ptyId);
  };
}

// === Phase 3: hidden-pane retention (PR-A) ==================================
// When enabled (settings toggle, daemon mode only), hidden panes' PTY output
// is queued by the scheduler but never parsed. A pane whose backlog overflowed
// is DIRTY — its xterm buffer is stale — and must be re-synchronized before it
// is shown (reveal) or read (MCP pane.search / input.readScreen). PR-A resyncs
// via the existing raw reconnect replay; PR-B swaps the replay payload for a
// daemon-side parsed snapshot without touching this protocol.

/** Retention applies only to daemon-backed sessions: dirtiness is recoverable
 *  precisely because the daemon RingBuffer retains the authoritative bytes. */
/**
 * Write a REPLAY payload into xterm with the OSC 52 clipboard bridge muted for
 * the duration (#998). The mute is released in xterm write CALLBACK — after the
 * bytes are parsed — because releasing synchronously would unmute while the
 * escape sequences are still queued, which is the bug itself.
 *
 * Live bytes must NOT come through here: a copy the user makes while a pane is
 * busy is real. Daemon replay bytes are source-labelled before they cross IPC.
 */
function writeReplayed(term: Terminal, data: string | Uint8Array, mute: ReplayMute): void {
  const release = beginReplayWrite(mute);
  try {
    term.write(data, release);
  } catch (err) {
    // Disposed mid-write: the callback never arrives, so release here or the
    // bridge stays muted for the rest of this terminal life.
    release();
    throw err;
  }
}

function writePtyDataImmediately(
  term: Terminal,
  payload: PtyDataPayload,
  mute: ReplayMute,
): void {
  if (payload.replay) writeReplayed(term, payload.data, mute);
  else term.write(payload.data);
}

/**
 * #1255: the dimensions a fit() would apply right now, or null when the fit
 * must be skipped — container not measurable, or the proposal is below the
 * shared geometry floor. Applying a sub-floor fit reflows the entire
 * scrollback at that width and permanently garbles the pane; the daemon
 * would clamp the PTY side to MIN_SAFE_COLS anyway, splitting the two sides
 * of the pipe. Callers skip; a later resize tick (layout settled, pane
 * revealed, font swapped) re-proposes.
 *
 * A container that is not laid out (display:none workspace) is not
 * measurable even when FitAddon returns numbers: its computed width/height
 * read back as the declared "100%", which FitAddon parses as 100px and turns
 * into a ~11x5 proposal that clears the floor. Sending that on a daemon
 * reattach shrank every background pane's PTY at app start.
 */
function proposedSafeDimensions(
  addon: FitAddon | null | undefined,
  container: HTMLElement | null | undefined,
): { cols: number; rows: number } | null {
  if (!addon) return null;
  try {
    const dims = addon.proposeDimensions();
    if (!dims) return null;
    // A fixed grid is the owner's size, not a transient measurement: the
    // floor protects against mid-layout fits, which this never is.
    if (addon instanceof FixedGeometryFitAddon) return dims;
    if (!container || container.offsetWidth === 0 || container.offsetHeight === 0) return null;
    if (!isSafeGeometry(dims.cols, dims.rows)) return null;
    return dims;
  } catch {
    return null; // disposed addon — caller's other guards own teardown
  }
}

function hiddenRetentionActive(): boolean {
  return isDaemonModeActive() && useStore.getState().hiddenPaneRetentionEnabled;
}

/** Reveal-time flush cap (GPU repaint-burst fix, 2026-07-21). A retained
 *  backlog handed to xterm in one shot on reveal is a single giant parse that
 *  dirties the whole viewport and rasters it across many consecutive frames —
 *  the measured workspace-switch burst. Above this size the backlog goes to
 *  the budgeted priority drain instead, which catches up over frames.
 *
 *  It used to be discarded for a daemon resync instead; that re-parsed the
 *  whole ring at the current width and garbled history written at another
 *  width. MAX_QUEUE_CHARS (2 MB, scheduler) is still the HARD (memory) cap
 *  that force-discards and resyncs.
 *
 *  Threshold: xterm parses ~5–35 MB/s (xterm.js flow-control docs), so 256 KB
 *  is ~7–50 ms of parse — the point where a reveal starts spanning multiple
 *  frames and the raster becomes perceptible. */
const REVEAL_FLUSH_MAX_CHARS = 256 * 1024;

/** The cursor blink a shown pane gets (there is no setting for it). A pane
 *  nobody sees gets none; see the blink effect in useTerminal. */
const CURSOR_BLINK = true;

/** One-shot diagnostic latch: logged at the first data event that arrives for
 *  a HIDDEN pane (the earliest moment the retention decision matters), with
 *  every gate input — the dogfood answer to "why is retention (not) engaging
 *  in this session". Mirrored into the main log. */
let retentionGateLogged = false;
function logRetentionGateOnce(retain: boolean): void {
  if (retentionGateLogged) return;
  retentionGateLogged = true;
  console.log(`[wmux:hidden-retention] first hidden-pane data event: retain=${retain} daemonMode=${isDaemonModeActive()} settingsFlag=${useStore.getState().hiddenPaneRetentionEnabled}`);
}

/** Resync must settle within this budget or we degrade to the stale screen
 *  (never a stuck pane, never a cleared ptyId). */
const RESYNC_TIMEOUT_MS = 8_000;
/** Hard cap on bytes buffered while a resync replay is in flight (the ring is
 *  ≤8MB; anything past this means the flush marker is not coming). */
const RESYNC_BUFFER_MAX_CHARS = 32 * 1024 * 1024;

interface ResyncState {
  pending: boolean;
  /** pty:data received while the resync replay is in flight — held out of
   *  xterm so the reset below cannot race half-parsed replay bytes. */
  buffer: PtyDataPayload[];
  bufferedChars: number;
  resolvers: Array<() => void>;
  timer: ReturnType<typeof setTimeout> | null;
  /** P0-2: a degraded (failed) resync leaves the pane DIRTY so the next
   *  reveal/read retries, but retries are suppressed until this timestamp so
   *  a polling agent cannot storm a struggling daemon with back-to-back
   *  resync attempts. */
  degradedUntil: number;
  /** P0-5: the in-flight resync fell back from pty.resync to the raw
   *  pty.reconnect path — the settlement log must report
   *  mechanism=dirty-raw-fallback, not dirty-snapshot, or doctor's counters
   *  mask fallback regressions (codex, PR #470). */
  viaRawFallback: boolean;
  /** What pty.resync answered for the resync in flight ('snapshot' | 'raw'). */
  mode: string;
  /** How the last resync settled, for the engine-swap log. */
  lastMechanism: string;
  /** Main started the resync in flight (armResync), not this terminal: only
   *  then does main's failure notice settle it. */
  byMain: boolean;
  /** The resync's replay carries output this pane never got live (main
   *  started or joined it: the session pipe fell behind), so deliverPtyData
   *  folds the keyboard negotiation forward over it. */
  foldReplay: boolean;
}

/** Cooldown between resync retries after a degrade. Long enough to ride out a
 *  daemon restart, short enough that the next deliberate workspace switch
 *  usually retries. */
const RESYNC_DEGRADED_COOLDOWN_MS = 30_000;

// [wmux:reveal-timing] — how long a freshly mounted, visible pane waits for
// its screen (the cold-park reveal). A timing window opens at mount and
// closes at the attach flush marker; each stage logs at most once per window
// with the elapsed ms since mount, so one reveal costs about five lines.
// Stages outside a window (a later daemon:connected reattach, a hidden
// mount at startup) do not log. Mirrored into the main log like the other
// [wmux:*] lines.
const revealTimingT0 = new Map<string, number>();
function revealTiming(ptyId: string, stage: string, extra = ''): void {
  const t0 = revealTimingT0.get(ptyId);
  if (t0 === undefined) return;
  const dt = (performance.now() - t0).toFixed(1);
  console.log(`[wmux:reveal-timing] ptyId=${ptyId} stage=${stage} +${dt}ms${extra ? ` ${extra}` : ''}`);
}

// Read-path hydration (MCP pane.search / input.readScreen): a dirty hidden
// pane must be re-synced before its buffer is scanned, or agents silently read
// stale output. Keyed by ptyId; registered per mounted terminal.
const hydrateRegistry = new Map<string, () => Promise<boolean>>();
/** Longest a read waits for a painted cold frame to be swapped out. */
const COLD_FRAME_READ_WAIT_MS = 3000;
export async function hydrateTerminalForRead(ptyId: string): Promise<boolean> {
  // #2398 — a session left suspended while its pane is hidden has no screen
  // to hydrate, and a read must never start it.
  if (useStore.getState().ptyDeferredById?.[ptyId]) return false;
  const fn = hydrateRegistry.get(ptyId);
  return fn ? await fn() : false;
}

// #2398 — a raw terminal write to a session main holds no pipe to (a hidden
// pane's suspended session attached without promoting, say) attaches it the
// way first showing the pane would: through that pane's own reattach, so the
// replay lands once. Keyed by ptyId; registered per mounted terminal.
const writeAttachRegistry = new Map<string, (promote: boolean) => Promise<boolean | void> | undefined>();
/**
 * Attach a mounted pane's session: 'unmounted' when no mounted pane holds it.
 * `promote: false` (a stop key) never starts the session, whether the pane is
 * shown or not: it attaches a live one, and answers 'not-running' for one the
 * pane knows is not running (held suspended, or a WSL recovery waiting for
 * its Retry) or that the daemon reports suspended.
 */
export async function attachForWrite(ptyId: string, promote = true): Promise<'unmounted' | 'attached' | 'not-running'> {
  const fn = writeAttachRegistry.get(ptyId);
  if (!fn) return 'unmounted';
  return (await fn(promote)) === false ? 'not-running' : 'attached';
}

// Monotonic token source so each useTerminal instance gets a stable, unique key
// in the shared WebGL context pool. We never key the pool on ptyId directly —
// a fast unmount→remount can briefly run two instances on the same ptyId, and
// the pool's accounting must treat them as distinct slots.
let webglTokenSeq = 0;

// EXPERIMENTAL (uiSlice.terminalSharedWebgl, default off): every pane draws
// through one shared WebGL2 context (terminal/sharedWebgl) instead of one of
// its own. Read when a pane's addon is built, so a change applies to addons
// built after it. Such a pane holds no context, so it takes no slot in the
// context pool and is never evicted to the DOM renderer.
//
// The renderer is a separate chunk, loaded once the flag is seen on (at start,
// on session restore, or when it is switched on). A pane built before the chunk
// has loaded gets the stock addon, as with the flag off, and keeps it. A load
// that failed is retried the next time the flag is switched on.
function sharedWebglAddonClass(replaces?: WebglAddon) {
  return sharedWebglAddonClassFor(useStore.getState().terminalSharedWebgl === true, replaces);
}
webglContextPool.setUnbudgeted(() => sharedWebglAddonClass() !== null);
if (useStore.getState().terminalSharedWebgl === true) void preloadSharedWebgl();
useStore.subscribe((state, prev) => {
  if (state.terminalSharedWebgl === true && prev.terminalSharedWebgl !== true) void preloadSharedWebgl();
});

// EXPERIMENTAL Labs wongtty switch (uiSlice.terminalWongtty, default off): the
// engine controller (terminal/wongtty/engineController) decides which engine
// every pane runs (uiSlice.terminalEngine), and a pane rebuilds its terminal
// with that engine when it changes: a live swap that keeps the session's
// content (the swap carry below). wongtty draws with its own WebGL renderer
// (one context per page), so its panes skip the WebGL addon and the pool.

/** The engine a terminal instance was built by. */
function engineOf(terminal: Terminal): TerminalEngine {
  return isWongttyTerminal(terminal) ? 'wongtty' : 'xterm';
}

/** The old terminal's kitty keyboard flags, pushed (`CSI > flags u`) onto the
 *  new terminal's empty stack. The session snapshot a swap replays does not
 *  carry them (outputModeTracker records no kitty state), so the swap writes
 *  them after it. A push rather than a set (`CSI = flags ; 1 u`): wongtty
 *  reports the top of its stack, which a set leaves empty. */
function kittySetFlags(flags: number): string {
  return `\x1b[>${flags}u`;
}

/** The kitty flags put back after a repaint: the stack popped empty first, so
 *  a raw replay that already pushed the program's own flags does not end up
 *  with them twice (the program's one pop on exit would leave them set). */
function kittyRestoreFlags(flags: number): string {
  return KITTY_FLAGS_RESET + kittySetFlags(flags);
}

/** A kitty flags push, pop or set (`CSI > n u`, `CSI < n u`, `CSI = n ; m u`). */
// eslint-disable-next-line no-control-regex -- matches an escape sequence
const KITTY_NEGOTIATION = /\x1b\[[<>=][\d;]*u/;

/** What a pane hands from its old terminal to the one an engine swap builds.
 *  Saved by the old terminal's cleanup, read by the new mount. */
interface SwapCarry {
  ptyId: string;
  from: TerminalEngine;
  to: TerminalEngine;
  at: number;
  cols: number;
  rows: number;
  fromBottom: number;
  focused: boolean;
  keyboard: RemoteKeyboardState;
  kittyFlags: number;
  bufferType: string;
  restoreBookmarks: ((target: Terminal) => void) | null;
  /** Local mode only (no daemon to replay from): the old terminal serialized,
   *  and the live output that arrived after it (usePaneEngine's capture). */
  transplant: Transplant | null;
  /** Daemon mode: the old terminal serialized, painted only if the swap's
   *  repaint from the daemon fails (a session gone, a dead one the daemon
   *  cannot serialize), so the pane never ends up empty. */
  fallback: string | null;
}

interface Transplant {
  ptyId: string;
  snapshot: string;
  tail: PtyDataPayload[];
}

/** What the swap still owes once its screen has been repainted (the swap
 *  resync, or for a hidden pane the reveal resync that follows). */
interface SwapFinish {
  terminal: Terminal;
  fromBottom: number;
  kittyFlags: number;
  restoreBookmarks: ((target: Terminal) => void) | null;
  fallback: string | null;
}

// R17 settle signal: the panes whose terminal is not on the active engine yet,
// or whose swap repaint has not settled, counted on the document element for
// the e2e (and a curious devtools user).
const enginePendingPanes = new Set<string>();
/** Longest unfinished escape sequence (an OSC image, say) a local swap
 *  carries to the new terminal; past it the sequence's start is lost. */
const SWAP_SCAN_MAX_HELD = 64 * 1024;
function setEnginePending(token: string, pending: boolean): void {
  const had = enginePendingPanes.has(token);
  if (pending === had) return;
  if (pending) enginePendingPanes.add(token); else enginePendingPanes.delete(token);
  if (typeof document !== 'undefined') document.documentElement.dataset.terminalEnginePending = String(enginePendingPanes.size);
}


// A hidden terminal KEEPS its WebGL context. It gives the context back only
// when webglContextPool evicts it (LRU, once more terminals want one than the
// budget allows) or when it unmounts. Rebuilding the renderer on reveal is the
// expensive part of a view switch: context creation plus a synchronous shader
// compile, measured at ~225 ms per terminal (2026-10-06), and it runs inside
// the switch's input task, so the pane paints only after it. A 5 s hidden-release
// timer used to free contexts with no budget pressure, which made every reveal
// of a pane hidden longer than that pay this cost (switch input-to-paint
// 300–600 ms, against 40–70 ms with the context kept). A hidden xterm does not
// render, so a held context costs GPU memory only, and the pool bounds it.

// RCA A1 — reconnect-with-retry policy lives in its own module so it can be
// unit-tested without xterm/zustand/electron. Bound to the live deps here.
function reconnectPtyWithRetry(ptyId: string, isCurrent: () => boolean, onRecoveryError?: (message: string | null, info?: ReconnectSettleInfo) => void, promote = true, joinOnly = false): Promise<{ cols: number; rows: number } | null> {
  return reconnectPtyWithRetryImpl(ptyId, isCurrent, {
    // #2398 — a hidden pane attaches without promoting a suspended session;
    // a stop key (joinOnly) does not even start an exec or supervised unit.
    reconnect: (id) => window.electronAPI.pty.reconnect(id, joinOnly ? { promote, joinOnly } : { promote }),
    setDeferred: (id, deferred) => useStore.getState().setPtyDeferred?.(id, deferred),
    onLostCwd: noticeMissingCwd,
    onRecoveryError,
    clearPtyId: (id, recovery) => useStore.getState().clearSurfacePtyIdByPty(id, recovery),
    setUnconfirmed: (id, unconfirmed) => useStore.getState().setPtysUnconfirmed([id], unconfirmed),
    isUnconfirmed: (id) => awaitsReconcile(useStore.getState(), id),
    requestReconcile,
  });
}

/**
 * #766/#882 — tell the daemon whether a desk renderer can see this pane.
 *
 * Fire-and-forget: local mode ignores it, and the value is re-sent on every
 * visibility flip and after a daemon reattach, so one lost report self-corrects.
 * Optional-chain style guard, as at resync: a packaged app updated under a
 * running renderer can leave a preload that does not expose the method yet.
 */
function reportViewerVisibility(ptyId: string | null | undefined, visible: boolean): void {
  if (!ptyId) return;
  if (typeof window.electronAPI.pty.setViewerVisibility !== 'function') return;
  window.electronAPI.pty.setViewerVisibility(ptyId, visible);
}

// Lightweight copy feedback toast — injects/removes a DOM element
let copyToastTimer: ReturnType<typeof setTimeout> | null = null;
function showCopyToast() {
  showCopyToastText(t('terminal.copied'));
}

/** The success toast with caller-supplied text — a remote mirror names the
 *  host a clipboard write came from, so it is never silent. */
export function showCopyToastText(text: string) {
  let el = document.getElementById('wmux-copy-toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'wmux-copy-toast';
    el.style.cssText = 'position:fixed;bottom:28px;left:50%;transform:translateX(-50%);background:var(--accent-green);color:var(--bg-base);font-family:monospace;font-size:11px;font-weight:600;padding:3px 12px;border-radius:4px;z-index:9999;pointer-events:none;opacity:0;transition:opacity 0.2s';
    document.body.appendChild(el);
  }
  el.textContent = text;
  el.style.opacity = '1';
  if (copyToastTimer) clearTimeout(copyToastTimer);
  copyToastTimer = setTimeout(() => { el!.style.opacity = '0'; }, 1200);
}

// Surfaces openPath outcomes that the user cannot otherwise see — without
// this, Ctrl+clicking (mac: Cmd+clicking) an .exe (blocked main-side) or a missing file
// silently reveals the parent folder via showItemInFolder with no
// explanation, which reads as "the click didn't do anything." Yellow for
// blocked (security gate), red for generic failure (file gone, no
// associated app). Shares no DOM with the copy toasts so they can briefly
// overlap if a user copies-then-clicks in quick succession.
let openPathToastTimer: ReturnType<typeof setTimeout> | null = null;
/** Toast for each reason a terminal file link opened nothing. */
const FAILURE_TOAST = {
  remote: 'terminal.openPathRemote',
  'viewer-only': 'terminal.openPathViewerOnly',
  'not-found': 'terminal.openPathNotFound',
} as const satisfies Record<OpenFailure, string>;

function showOpenPathToast(messageKey: 'terminal.openPathBlocked' | 'terminal.openPathFailed' | 'terminal.openPathProtected' | 'terminal.openPathNotFound' | 'terminal.openPathRemote' | 'terminal.openPathViewerOnly') {
  let el = document.getElementById('wmux-openpath-toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'wmux-openpath-toast';
    el.style.cssText = 'position:fixed;bottom:28px;left:50%;transform:translateX(-50%);color:var(--bg-base);font-family:monospace;font-size:11px;font-weight:600;padding:3px 12px;border-radius:4px;z-index:9999;pointer-events:none;opacity:0;transition:opacity 0.2s';
    document.body.appendChild(el);
  }
  el.style.background = messageKey !== 'terminal.openPathFailed' && messageKey !== 'terminal.openPathNotFound'
    ? 'var(--accent-yellow)'
    : 'var(--accent-red)';
  el.textContent = t(messageKey);
  el.style.opacity = '1';
  if (openPathToastTimer) clearTimeout(openPathToastTimer);
  openPathToastTimer = setTimeout(() => { el!.style.opacity = '0'; }, 2400);
}

// Error variant — surfaced when clipboardAPI.writeText rejects so the user
// learns the copy failed instead of silently believing it succeeded.
// Shares no DOM with the success toast so the two can briefly overlap.
let copyErrorToastTimer: ReturnType<typeof setTimeout> | null = null;
function showCopyErrorToast() {
  let el = document.getElementById('wmux-copy-error-toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'wmux-copy-error-toast';
    el.style.cssText = 'position:fixed;bottom:28px;left:50%;transform:translateX(-50%);background:var(--accent-red);color:var(--bg-base);font-family:monospace;font-size:11px;font-weight:600;padding:3px 12px;border-radius:4px;z-index:9999;pointer-events:none;opacity:0;transition:opacity 0.2s';
    document.body.appendChild(el);
  }
  el.textContent = t('terminal.copyFailed');
  el.style.opacity = '1';
  if (copyErrorToastTimer) clearTimeout(copyErrorToastTimer);
  copyErrorToastTimer = setTimeout(() => { el!.style.opacity = '0'; }, 1800);
}

// The pane's foreground app has mouse tracking on, so a plain left-drag never
// reaches xterm's SelectionService and no highlight appears. The override is
// the one xterm already implements in `shouldForceSelection`: `event.shiftKey`
// off macOS (what Windows Terminal / iTerm2 teach, and what wmux uses for
// Shift+right-click paste), `event.altKey` on macOS — so the hint has to name
// the key for THIS platform, or it sends the user to a modifier that does
// nothing. Longer-lived than the copy toasts because this one is
// instructional, not an acknowledgement.
let mouseOwnedToastTimer: ReturnType<typeof setTimeout> | null = null;
const MOUSE_OWNED_HINT_KEYS = { mac: 'terminal.mouseOwnedSelectHintMac', other: 'terminal.mouseOwnedSelectHint' } as const;
/** #2293: the same toast, for a wheel scroll that cleared the selection. */
const ALT_WHEEL_SELECTION_HINT_KEYS = { mac: 'terminal.altWheelSelectionHintMac', other: 'terminal.altWheelSelectionHint' } as const;
function showMouseOwnedHintToast(keys: { mac: string; other: string } = MOUSE_OWNED_HINT_KEYS, visibleMs = 3200) {
  let el = document.getElementById('wmux-mouse-owned-toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'wmux-mouse-owned-toast';
    el.style.cssText = 'position:fixed;bottom:28px;left:50%;transform:translateX(-50%);background:var(--accent-yellow);color:var(--bg-base);font-family:monospace;font-size:11px;font-weight:600;padding:3px 12px;border-radius:4px;z-index:9999;pointer-events:none;opacity:0;transition:opacity 0.2s';
    document.body.appendChild(el);
  }
  const node = el;
  node.textContent = t(window.electronAPI?.platform === 'darwin' ? keys.mac : keys.other);
  node.style.opacity = '1';
  if (mouseOwnedToastTimer) clearTimeout(mouseOwnedToastTimer);
  mouseOwnedToastTimer = setTimeout(() => { node.style.opacity = '0'; }, visibleMs);
}

/**
 * Centralized async copy helper. main may now `throw` on validation/size/lock
 * failures (clipboard.handler), so renderer must await + catch to surface the
 * error rather than silently dropping it. On failure we keep the selection
 * so the user can retry without re-dragging.
 *
 * Forgiving about a missing terminal — callers may pass `null` during
 * teardown. Pure branching logic lives in `runCopyWithFeedback` so tests
 * don't need a DOM.
 */
export function copySelectionWithFeedback(
  terminal: { clearSelection(): void } | null,
  selection: string,
  options?: { keepSelection?: boolean; ptyId?: string },
): Promise<void> {
  // `ptyId` names the pane whose agent reply a selection may be a span of
  // (clean copy). Absent, e.g. a remote mirror: the selection as it is.
  const ptyId = options?.ptyId;
  return runCopyWithFeedback(selection, {
    resolve: ptyId ? (text) => resolveCopyText(ptyId, text) : undefined,
    // Newest copy wins, explicit or copy-on-select (cleanCopyResolve startCopy).
    isCurrent: startCopy(),
    write: (text) => window.clipboardAPI.writeText(toPlatformClipboardText(text, window.electronAPI?.platform)),
    // `keepSelection` leaves the highlight in place after a successful copy.
    // The right-click copy path uses this so the selection survives the
    // gesture: the old async clearSelection() wiped it a tick later, and a
    // fast second right-click then saw an empty selection and fell through to
    // the paste branch — the reported copy↔paste collision. Keeping the
    // selection makes a repeat right-click copy again (idempotent) instead.
    clearSelection: () => { if (!options?.keepSelection) terminal?.clearSelection(); },
    onSuccess: showCopyToast,
    onError: showCopyErrorToast,
  });
}

// How long after a right-click copy we suppress a right-click paste. A second
// contextmenu within this window is treated as a stray repeat of the copy
// gesture (double right-click, or the selection getting wiped by incoming PTY
// data between two intentional clicks) rather than an intent to paste. This is
// the deterministic guard that kills the copy↔paste collision even when the
// selection is no longer present on the second click.
const RIGHT_CLICK_PASTE_SUPPRESS_MS = 300;

export interface ContextMenuEvent {
  x: number;
  y: number;
  hasSelection: boolean;
  selectedText: string;
  linkUrl: string | null;
}

interface UseTerminalOptions {
  ptyId: string | null;
  /** Combined visibility flag: true only when the terminal's workspace AND surface tab are both active.
   *  When false the terminal DOM container may be hidden (display:none / zero-size). */
  isVisible?: boolean;
  /** What the daemon's viewer report (#766) says: `isVisible`, except that a
   *  rail page over the Workspaces page does not count as hiding the pane. The
   *  page is a short trip away from a desk that keeps the pane's size, so a
   *  phone is not handed the PTY geometry (and the desk does not take it back,
   *  a SIGWINCH each way) on every Fleet visit. Defaults to `isVisible`. */
  deskVisible?: boolean;
  /** If set, load scrollback content from this file (surfaceId) before connecting PTY data */
  scrollbackFile?: string;
  /** Called once when the first chunk of PTY data is received (useful for hiding restore overlays) */
  onFirstData?: () => void;
  onRecoveryError?: (message: string | null, info?: { cwdMissing?: boolean }) => void;
  /** Called on right-click to show context menu */
  onContextMenu?: (e: ContextMenuEvent) => void;
  /**
   * Does this surface own the Rich Input chord (⌘G / Ctrl+G)?
   *
   * `useComposeShortcut` acts on the ACTIVE LEAF's pty, so only the terminal
   * that is the active surface can honour the key. A non-owning xterm —
   * FloatingPane (Ctrl+`), Deck's BrainTerminalEmbed — must keep encoding
   * 0x07, or the chord is swallowed here and declined there: a dead key, or a
   * popover aimed at a different pane (#1280 review). Defaults to false so a
   * future embed is dead-key-safe until it opts in.
   */
  ownsComposeShortcut?: boolean;
  /**
   * The pane's grid is owned elsewhere (wmux web mirrors a desktop pane, and
   * the daemon answers any other viewer's resize with `409 desk-owns-size`).
   * When set, the grid is pinned to these cols/rows, the font size is fitted
   * to the container instead of the grid, and `pty.resize` is never called.
   * Absent (the desktop) → the normal fit, unchanged.
   */
  fixedGeometry?: FixedGeometry | null;
  /**
   * #2398 — the surface is on screen in the sense that starts a shell
   * (stores/selectors/surfaceShown.ts). False: a reattach leaves a suspended
   * session suspended (deferred), and the first show promotes it. Defaults to
   * true (a terminal outside a workspace surface).
   */
  surfaceShown?: boolean;
  /**
   * Keystrokes go to this pane (the active pane of the shown workspace). Set,
   * it opts the pane into the unfocused redraw cap: while visible but neither
   * focused, pointed at nor selected in, its output reaches xterm on the
   * shared unfocused tick (terminalOutputScheduler). Absent (floating and
   * embedded terminals) → never capped.
   */
  isFocused?: boolean;
}

// Clears of the shared glyph atlases made because the fonts settled while a
// pane was hidden (atlasStaleRef). One clear covers every pane marked before
// it, so a return to many parked panes clears once.
let fontAtlasClears = 0;

export function useTerminal(containerRef: React.RefObject<HTMLDivElement | null>, options: UseTerminalOptions) {
  const terminalRef = useRef<Terminal | null>(null);
  // #1256: the live instance, published as STATE. The ref is populated by
  // mutation inside the mount effect (fresh Terminal or an adopted parked
  // one) — no re-render follows, so a consumer that captured
  // `terminalRef.current` at render time keeps a null (before the instance
  // exists) or a detached instance (after adoption swapped it) for as long as
  // nothing else happens to re-render. Terminal.tsx passes this state to the
  // scroll-to-bottom button and the bookmark indicator; their subscriptions
  // and click handlers now track the real instance because identity changes
  // re-render.
  const [terminalInstance, setTerminalInstance] = useState<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  /**
   * A fit() that the selection guard skipped, and nobody re-ran (#747).
   *
   * Every guarded site defers on the same reasoning: xterm clears the active
   * selection on any rowsChanged, so skip now and let "the next ResizeObserver
   * tick" handle it once the user releases. But releasing a selection is not a
   * size change and fires no tick. If nothing else resized the container
   * afterwards, xterm — and, through sendResize, the daemon PTY — stayed pinned
   * to the pre-resize cols/rows: output wrapped at the wrong column and
   * full-screen TUIs drew against stale dimensions until something unrelated
   * happened to resize.
   *
   * Set by any site that skips; settled by the onSelectionChange handler in the
   * create effect, which re-runs the real fit once the selection is gone.
   */
  const pendingFitRef = useRef(false);
  const searchAddonRef = useRef<SearchAddon | null>(null);
  // WebGL addon ref — shared across effects so visibility toggling can
  // dispose/recreate the addon without exceeding the GPU context limit.
  const webglAddonRef = useRef<WebglAddon | null>(null);
  // loadWebgl closure ref — set by the main effect, called by visibility effect.
  const loadWebglRef = useRef<(() => void) | null>(null);
  // disposeWebgl closure ref — the pool calls this to evict our context.
  const disposeWebglRef = useRef<(() => void) | null>(null);
  // Stable unique token for this terminal's slot in the shared WebGL pool.
  const webglTokenRef = useRef<string>('');
  if (!webglTokenRef.current) webglTokenRef.current = `wgl-${++webglTokenSeq}`;
  // Glyph-corruption repair scheduler (issue #166) — created by the main
  // effect, also poked by the visibility effect on regain.
  const glyphRepaintRef = useRef<GlyphRepaintScheduler | null>(null);
  // Cold frame of a pane mounted hidden — set by the main effect, armed and
  // painted by the visibility effect on the pane's first reveal.
  const coldFrameRevealRef = useRef<{ arm: () => void; paint: () => void } | null>(null);
  const { ptyId, isVisible = true, scrollbackFile, onFirstData, onContextMenu, ownsComposeShortcut = false } = options;
  const deskVisible = options.deskVisible ?? isVisible;
  const ptyIdRef = useRef(ptyId);
  ptyIdRef.current = ptyId;
  const fixedGeometryRef = useRef<FixedGeometry | null>(options.fixedGeometry ?? null);
  fixedGeometryRef.current = options.fixedGeometry ?? null;
  const fixedCols = options.fixedGeometry?.cols;
  const fixedRows = options.fixedGeometry?.rows;
  // Live visibility for long-lived callbacks (the burst repaint below) — the
  // closure value captured at mount would go stale across workspace switches.
  const isVisibleRef = useRef(isVisible);
  isVisibleRef.current = isVisible;
  // #882 — last value reported to the daemon for this pane. Read by the daemon
  // reattach path, which is keyed on ptyId alone and would otherwise capture a
  // stale value. Seeded to the same optimistic default the daemon holds.
  const viewerVisibleRef = useRef(true);
  // #1002 — true while this pane's daemon reattach is still retrying. The park
  // decision reads it: reconnectPtyWithRetry bails the moment terminalRef goes
  // null, so a restructure mid-reconnect kills the attempt, and an adopting
  // mount that also skips its own active-at-mount reconnect would leave the
  // pane with no session pipe at all. Reset per effect run, like the local
  // in-flight guard it mirrors.
  const reconnectInFlightRef = useRef(false);
  // True while the last settled reattach left this pane without a session
  // pipe (rate limited, WSL recovery pending). Also refuses the park.
  const reconnectPendingRef = useRef(false);
  // #2398 — read by the reattach (keyed on ptyId alone): promote only while
  // shown. deferredAttachRef: the last reattach left the session suspended.
  const surfaceShown = options.surfaceShown ?? true;
  const promoteRef = useRef(surfaceShown);
  promoteRef.current = surfaceShown;
  const deferredAttachRef = useRef(false);
  // The mount's first-resize gate (firstResizeGate.ts): while it is closed no
  // PTY resize goes out, and the mount's reattach waits for it.
  const resizeGateRef = useRef<FirstResizeGate | null>(null);
  // A reattach's stored-size send (#1847) the closed gate held back, sent
  // when it opens on a pane that cannot measure itself. Fit sizes are not
  // kept: they are the fallback font's, and the gate refits instead.
  const heldResizeRef = useRef<{ ptyId: string; cols: number; rows: number } | null>(null);
  // Set while a reveal's WebGL build is still queued (the visibility effect):
  // no fit runs and no measured size goes out meanwhile. Either would use the
  // DOM renderer's cell, which the build is about to replace, so the PTY would
  // get a size the pane never shows. Whatever ends the wait fits and sends.
  const revealHoldRef = useRef<object | null>(null);
  // Set while a reveal's held output is still draining or parsing, or xterm
  // has not yet been told the revealed pane is on screen (the visibility
  // effect, revealCatchup.ts): no fit runs meanwhile, since the held bytes
  // were written for the old width and a paused renderer keeps the old
  // canvas. Its end fits.
  const revealCatchupRef = useRef<object | null>(null);
  // Whether xterm has been told the shown pane is on screen since it was last
  // hidden: until then a reveal's fit waits for it (the visibility effect).
  const revealShownRef = useRef(isVisible);
  // Set when the fonts settled while the pane was hidden and held a WebGL
  // renderer: its glyph atlas was drawn with the fallback font, and the hidden
  // pane skipped the rebuild. Holds fontAtlasClears as it was then; the
  // reveal's fit clears the shared atlases unless a clear already ran since.
  const atlasStaleRef = useRef<number | null>(null);
  // Set by the main effect: its container-resize fit (runFit) and a reset of
  // its last-sent cache. The hold's release fits through runFit, so the size
  // it sends is the one cached, and resets the cache first: sends dropped
  // during the wait (a reattach's re-assert) must not dedupe a later fit.
  const runFitRef = useRef<(() => boolean) | null>(null);
  const resetSentRef = useRef<(() => void) | null>(null);
  // A measured send the hold dropped, with the size to send instead if the
  // hold ends without a fit (the pane hidden again first): the session's
  // stored size when a reattach recorded one, else the grid the pane had.
  // Sent then as a stored-size send: the desk's first resize, which unmutes a
  // recovered session (#1847), must not be lost to the hold.
  const revealDroppedRef = useRef<{ ptyId: string; cols: number; rows: number } | null>(null);
  const firstShowReattachRef = useRef<(() => Promise<void> | undefined) | null>(null);
  // #1002 — set by the main effect when this mount adopted a parked terminal.
  // Read by the daemon reattach effect (which runs later in the same commit)
  // to skip its active-at-mount reconnect: the session pipe never detached, so
  // asking for one only buys the ring-buffer replay adoption exists to avoid.
  const adoptedAtMountRef = useRef(false);
  // An adopted terminal is moved into a container inside a Panel the layout
  // Group has not sized yet: the Group lays its new panel set out from its own
  // ResizeObserver, after this mount's effects. Until then the Panel keeps its
  // old or default size, the pane's chrome can overflow it (the Panel's inner
  // div scrolls, so a scrollbar takes width), and a fit reads a grid the pane
  // never keeps: a column short, rows of the old panel. Every fit site waits
  // while this is set; the container's first ResizeObserver callback, which
  // comes after the Group's layout, clears it and fits.
  const adoptFitPendingRef = useRef(false);
  // The adoption's first fit, set by the main effect: runs it when the layout
  // has arrived and no WebGL upgrade is still to come (`force`: the upgrade
  // has settled one way or the other). A park drops the WebGL renderer, and
  // until the upgrade rebuilds it xterm measures the DOM renderer's cell,
  // which at a fractional device pixel ratio is wider than WebGL's: a fit then
  // comes out a column short and the upgrade's refit sends the real width.
  const adoptSettleRef = useRef<((force?: boolean) => void) | null>(null);
  // Every fit site asks this first: while an adoption's first fit is held it
  // returns true (skip), after nudging that fit, which runs only once the
  // layout and the renderer are both in.
  const holdForAdopt = useCallback((): boolean => {
    if (!adoptFitPendingRef.current) return false;
    adoptSettleRef.current?.();
    return true;
  }, []);
  const retryReconnectRef = useRef<(() => Promise<void> | undefined) | null>(null);
  const onRecoveryErrorRef = useRef(options.onRecoveryError);
  onRecoveryErrorRef.current = options.onRecoveryError;
  const onFirstDataRef = useRef(onFirstData);
  onFirstDataRef.current = onFirstData;
  const onContextMenuRef = useRef(onContextMenu);
  onContextMenuRef.current = onContextMenu;
  const terminalFontSize = useStore((s) => s.terminalFontSize);
  const terminalFontFamily = useStore((s) => s.terminalFontFamily);
  const terminalCursorStyle = useStore((s) => s.terminalCursorStyle);
  const scrollbackLines = useStore((s) => s.scrollbackLines);
  const inlineImagesEnabled = useStore((s) => s.inlineImagesEnabled);
  const theme = useStore((s) => s.theme) as ThemeId;
  const customThemeColors = useStore((s) => s.customThemeColors);
  // Memoised on identity, not just value — same as RemoteMirrorTerminal.
  // `extractXtermColors` builds a new object every call, so a custom theme
  // handed the font/theme effect below a dep that never compared equal:
  // `options.theme` was re-assigned on EVERY render of every terminal. xterm
  // compares options by identity, so each assignment rebuilt the ColorSet and
  // fired onChangeColors; the webgl addon's link layer and renderer then
  // re-acquired the glyph atlas with two different deviceMaxTextureSize values
  // (2048 vs the GPU's), creating and dropping a TextureAtlas — two canvases —
  // per terminal per render. With ~10 streaming agent panes that was ~500
  // canvases/s, V8's external-memory limit, and a permanent major-GC storm
  // (#3000). Builtin themes come from a module constant and were already
  // stable; this makes custom ones behave the same.
  const xtermTheme = useMemo(
    () => (theme === 'custom' && customThemeColors
      ? extractXtermColors(customThemeColors)
      : XTERM_THEMES[theme as BuiltinThemeId] ?? XTERM_THEMES['catppuccin-mocha']),
    [theme, customThemeColors],
  );
  // Apps that emit true-color RGB foreground text (e.g. Claude Code, some
  // TUI tools) bypass our indexed ANSI palette mapping entirely — the color
  // renders exactly as specified, in BOTH directions: literal white on a
  // light theme's cream background (#74), and literal near-black on a dark
  // theme's near-black background (2026-07-15 dogfood report — "text turns
  // black while using Claude" on Amber). xterm's minimumContrastRatio nudges
  // just the offending cell's foreground until it clears the floor; see
  // resolveMinimumContrastRatio for why dark themes get a lower (2.5, not
  // 4.5) floor — it rescues genuinely-invisible text without forcing every
  // dark theme's intentionally-muted secondary text up to full AA.
  const minimumContrastRatio = useMemo(
    () => resolveMinimumContrastRatio(xtermTheme.background),
    [xtermTheme],
  );

  // Resize the daemon PTY without letting a rejected RPC float as an
  // "Uncaught (in promise)". Two transient daemon errors are expected here and
  // are both benign to the UI:
  //   • "rate limited" — a reconnect burst (many panes recreating at once)
  //     momentarily exceeds the daemon's per-socket cap (50 RPC/s, 1 s window).
  //     The dropped resize would otherwise strand the PTY at a stale geometry
  //     (callers update lastSentCols/Rows *before* the send, so an identical
  //     re-fit is suppressed and never retries). Re-send the *live* geometry
  //     once after the window clears (~1.1 s) so the size self-heals.
  //   • "not found" — the session was swapped/disposed mid-resize; the main
  //     pty:resize handler already retries-then-logs this, so we swallow it.
  // Returns the in-flight resize so a caller that must not touch xterm before
  // the daemon has applied the geometry (#1436's shrink path) can wait on it.
  // Every other caller ignores it, exactly as before.
  // Records a measured send the reveal hold dropped (revealDroppedRef). A size
  // already recorded (a reattach's stored size) is kept.
  const noteDroppedSend = useCallback((targetPtyId: string): void => {
    if (revealDroppedRef.current?.ptyId === targetPtyId) return;
    const term = terminalRef.current;
    if (term && isSafeGeometry(term.cols, term.rows)) revealDroppedRef.current = { ptyId: targetPtyId, cols: term.cols, rows: term.rows };
  }, []);
  // A reattach's re-assert about to be held: the session's own size is what
  // goes out if the pane is hidden again before the release fits.
  const noteHeldStoredSize = useCallback((targetPtyId: string, stored: { cols: number; rows: number } | null | undefined): void => {
    if (revealHoldRef.current && stored && isSafeGeometry(stored.cols, stored.rows)) {
      revealDroppedRef.current = { ptyId: targetPtyId, cols: stored.cols, rows: stored.rows };
    }
  }, []);
  const sendResize = useCallback((targetPtyId: string, cols: number, rows: number, storedSize = false): Promise<void> => {
    // The grid belongs to someone else (see `fixedGeometry`): never resize the
    // PTY. Gated here, not at the callers, so no fit path can get around it.
    if (fixedGeometryRef.current) return Promise.resolve();
    // Before the first-resize gate opens the grid is still the fallback
    // font's: keep the PTY at its size. The gate's own send (mount effect)
    // goes out unconditionally when it opens, so a caller that recorded
    // this size as sent is corrected then.
    if (resizeGateRef.current && !resizeGateRef.current.isOpen) {
      if (storedSize) heldResizeRef.current = { ptyId: targetPtyId, cols, rows };
      return Promise.resolve();
    }
    // A reveal's WebGL build is still due: the release refits and sends. The
    // proposals sent meanwhile (a reattach's re-assert, a resync's end)
    // measure the DOM cell. A stored size is the session's own, so it is no
    // SIGWINCH, and it unmutes a recovered session (#1847): that one goes.
    if (revealHoldRef.current && !storedSize) {
      noteDroppedSend(targetPtyId);
      return Promise.resolve();
    }
    return window.electronAPI.pty.resize(targetPtyId, cols, rows).catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes('rate limited')) return; // not-found / other: handled upstream
      window.setTimeout(() => {
        const term = terminalRef.current;
        // Bail if the terminal was disposed or the pane swapped PTYs meanwhile.
        if (!term || ptyIdRef.current !== targetPtyId) return;
        // Through the reveal hold like any measured send: its release (or,
        // hidden again first, the dropped-send fallback) sends instead.
        if (revealHoldRef.current) {
          noteDroppedSend(targetPtyId);
          return;
        }
        const { cols: c, rows: r } = term;
        if (c > 0 && r > 0) {
          window.electronAPI.pty.resize(targetPtyId, c, r).catch(() => { /* give up quietly */ });
        }
      }, 1100);
    });
  }, [noteDroppedSend]);

  // Phase 3 resync state — shared between the mount effect (pty listeners),
  // the visibility effect (dirty reveal) and the hydrate registry entry.
  const resyncRef = useRef<ResyncState>({
    pending: false, buffer: [], bufferedChars: 0, resolvers: [], timer: null,
    degradedUntil: 0, viaRawFallback: false, mode: 'snapshot', lastMechanism: '', byMain: false,
    foldReplay: false,
  });

  /** Put the pane into a resync's pending state: bytes held from here on. */
  const beginResync = useCallback((id: string, reason: string, byMain: boolean) => {
    const st = resyncRef.current;
    st.pending = true;
    st.byMain = byMain;
    st.foldReplay = byMain;
    st.buffer.length = 0;
    st.bufferedChars = 0;
    st.viaRawFallback = false;
    st.mode = 'snapshot';
    settleOutput(id);
    setPaneSyncUi(id, 'syncing');
    console.log(`[useTerminal] ${byMain ? 'resync' : 'hidden-pane resync'} ptyId=${id} (${reason}${byMain ? ', started by main' : ''})`);
  }, []);

  /**
   * Depth of in-flight REPLAY writes (#998). Non-zero means xterm is parsing
   * stored output rather than something happening now, which the OSC 52 handler
   * reads to keep a replayed clipboard write from overwriting the live
   * clipboard. A counter, not a boolean, because the replay paths write several
   * payloads back to back.
   *
   * Decremented in xterm's write callback, i.e. after the bytes are parsed —
   * decrementing synchronously would unmute while the escape sequences are
   * still queued, which is the entire bug. Callbacks are generation-scoped and
   * teardown bumps the generation, so a terminal disposed mid-parse can neither
   * leave the bridge muted nor unmute the terminal that replaces it.
   */
  const replayMuteRef = useRef<ReplayMute>(createReplayMute());

  // Labs wongtty switch: what an engine swap still owes the new terminal once
  // its screen is repainted (scroll offset, bookmarks, kitty flags). Taken by
  // the first repaint of that terminal (completeResyncFromFlush or
  // paintDeadSnapshot).
  const swapFinishRef = useRef<SwapFinish | null>(null);
  const takeSwapFinish = (term: Terminal): SwapFinish | null => {
    const finish = swapFinishRef.current;
    if (!finish || finish.terminal !== term) return null;
    swapFinishRef.current = null;
    return finish;
  };

  /** Degrade: release whatever was buffered as-is (no reset — no replay came).
   *  P0-2 (app-weight review): the pane STAYS DIRTY — a failed resync must not
   *  bless a stale screen as clean, or reveals/reads silently return
   *  incomplete output forever. The dirty flag makes the next reveal or
   *  hydrate-read retry; `degradedUntil` rate-limits those retries. The screen
   *  is stale-but-live (visible-pane writes bypass the dirty gate), never
   *  stuck, and the ptyId is never cleared. */
  const abortResync = useCallback((why: string) => {
    const st = resyncRef.current;
    if (!st.pending) return;
    st.pending = false;
    if (st.timer) { clearTimeout(st.timer); st.timer = null; }
    st.degradedUntil = Date.now() + RESYNC_DEGRADED_COOLDOWN_MS;
    st.lastMechanism = 'degraded';
    console.warn(`[wmux:reveal] ptyId=${ptyIdRef.current} mechanism=resync-degraded reason=${why} (stays dirty, retry after cooldown)`);
    const term = terminalRef.current;
    if (term) {
      try {
        // The first repaint of an engine swap's new terminal failed: it gets
        // the old terminal's own content (serialized at the swap) instead of
        // staying empty, and the held bytes go after it. Without one, what
        // the swap owes waits for a later repaint that works.
        const swapFinish = swapFinishRef.current?.fallback ? takeSwapFinish(term) : null;
        const fallback = swapFinish?.fallback ?? null;
        if (swapFinish && fallback) {
          // In band: a cold frame still queued in the terminal goes with the reset.
          term.write(REPAINT_BEGIN, () => { shellPromptModeResetFor(term)?.reset(); });
          writeReplayed(term, fallback, replayMuteRef.current);
          if (swapFinish.kittyFlags > 0) term.write(kittyRestoreFlags(swapFinish.kittyFlags));
          term.write(REPAINT_END);
          console.warn(`[wmux:engine-swap] ptyId=${ptyIdRef.current} repaint failed (${why}); painted the old terminal's content`);
        }
        for (const chunk of st.buffer) {
          writePtyDataImmediately(term, chunk, replayMuteRef.current);
          noteTerminalDirectWrite(term, chunk.data);
        }
        if (swapFinish && fallback) {
          const { restoreBookmarks, fromBottom } = swapFinish;
          term.write('', () => {
            try {
              restoreBookmarks?.(term);
              if (fromBottom > 0) term.scrollToLine(Math.max(0, term.buffer.active.baseY - fromBottom));
            } catch { /* disposed mid-restore — teardown owns cleanup */ }
          });
        }
      } catch { /* disposed mid-abort — teardown owns cleanup */ }
    }
    setPaneSyncUi(ptyIdRef.current ?? '', 'stale');
    st.buffer.length = 0;
    st.bufferedChars = 0;
    st.resolvers.splice(0).forEach((r) => r());
  }, []);

  /** Silent cancel for teardown/ptyId swap: no writes into a dying terminal.
   *  Takes the effect's CAPTURED ptyId — `ptyIdRef.current` may already hold
   *  the NEW pane's id when the previous effect's cleanup runs, which would
   *  clear the new pane's badge and strand the old one (CodeRabbit, PR #470). */
  const cancelResync = useCallback((cancelledPtyId: string | null) => {
    const st = resyncRef.current;
    if (st.timer) { clearTimeout(st.timer); st.timer = null; }
    st.pending = false;
    st.buffer.length = 0;
    st.bufferedChars = 0;
    st.degradedUntil = 0;
    st.viaRawFallback = false;
    setPaneSyncUi(cancelledPtyId ?? '', null);
    st.resolvers.splice(0).forEach((r) => r());
  }, []);

  /** PR-B: paint a dead session's serialized last screen. There is no flush
   *  marker coming (the payload rode the control RPC, not the session pipe),
   *  so this settles the resync state itself, mirroring the flush-complete
   *  contract: discard stale backlog → reset → write → clean. The dead
   *  process cannot own input-reporting modes, so the stale-replay resets are
   *  always appended (same rationale as staleReplayModeReset.ts, without the
   *  resumeAgent round-trip — dead is dead). */
  const paintDeadSnapshot = useCallback((payloadBase64: string) => {
    const st = resyncRef.current;
    if (!st.pending) return; // timed out or cancelled while the RPC ran
    st.pending = false;
    if (st.timer) { clearTimeout(st.timer); st.timer = null; }
    st.degradedUntil = 0;
    setPaneSyncUi(ptyIdRef.current ?? '', null);
    const term = terminalRef.current;
    if (term) {
      try {
        const bytes = Uint8Array.from(atob(payloadBase64), (c) => c.charCodeAt(0));
        console.log(`[wmux:reveal] ptyId=${ptyIdRef.current} mechanism=dead-snapshot payload=${bytes.length}`);
        st.lastMechanism = 'dead-snapshot';
        // An engine swap measured these on the terminal it replaced.
        const swapFinish = takeSwapFinish(term);
        // #1256: reset() snaps the viewport to the bottom, and this repaint
        // used to ship that snap — a user scrolled up in a hidden pane was
        // yanked down on reveal. Capture the distance from the bottom BEFORE
        // the reset (rows, the same convention terminalPark uses, so the
        // restore stays proportional if the repaint reflows line counts).
        // An engine swap's new terminal holds no scrollback yet: the offset is
        // the one the old terminal had.
        const fromBottom = Math.max(0, term.buffer.active.baseY - term.buffer.active.viewportY, swapFinish?.fromBottom ?? 0);
        // reset() disposes every marker; put the scrollback bookmarks back
        // once the snapshot has been parsed.
        let restoreBookmarks: ((target: Terminal) => void) | null = swapFinish ? swapFinish.restoreBookmarks : null;
        try {
          if (ptyIdRef.current && !swapFinish) restoreBookmarks = keepBookmarksAcrossRepaint(term, ptyIdRef.current, useStore);
        } catch { /* a bookmark carry never stops the repaint */ }
        discardTerminalOutput(term);
        term.reset();
        shellPromptModeResetFor(term)?.reset();
        // Historical bytes — clipboard bridge muted (#998).
        writeReplayed(term, bytes, replayMuteRef.current);
        term.write(STALE_REPLAY_INPUT_MODE_RESETS);
        term.write(STALE_REPLAY_DISPLAY_RESETS);
        // Preserve the source label for bytes held alongside the snapshot:
        // historical chunks are muted; genuinely live chunks remain trusted.
        for (const chunk of st.buffer) {
          writePtyDataImmediately(term, chunk, replayMuteRef.current);
        }
        if (restoreBookmarks) {
          const restore = restoreBookmarks;
          term.write('', () => {
            try { restore(term); } catch { /* disposed mid-restore — teardown owns cleanup */ }
          });
        }
        markTerminalClean(term);
        if (fromBottom > 0) {
          // Everything above went through term.write, and xterm invokes write
          // callbacks in write order — so an empty trailing write's callback
          // fires only after the repaint has fully parsed and the buffer's
          // baseY is final. That is the one moment a scrollToLine lands
          // where the user was. (Same parse-barrier shape as hydrateForRead.)
          term.write('', () => {
            try {
              term.scrollToLine(Math.max(0, term.buffer.active.baseY - fromBottom));
            } catch { /* disposed mid-restore — teardown owns cleanup */ }
          });
        }
      } catch { /* disposed mid-paint — teardown owns cleanup */ }
    }
    st.buffer.length = 0;
    st.bufferedChars = 0;
    st.resolvers.splice(0).forEach((r) => r());
  }, []);

  /** Re-synchronize a dirty pane's full screen state from the daemon while
   *  holding incoming bytes out of xterm; the flush-complete handler then
   *  resets the stale buffer and writes the replay onto the clean one.
   *  Resolves when the resync settles (replayed OR degraded). Never clears
   *  the ptyId — a dead session's last screen must survive reveal (unlike
   *  reconnectPtyWithRetry).
   *
   *  PR-B ladder: live-pipe snapshot reflush (pty.resync — no socket
   *  teardown, no input dead-zone) → legacy reconnect (raw replay over a
   *  fresh socket, PR-A behavior) → degrade to the stale-but-unstuck screen.
   *  Dead sessions short-circuit to a read-only serialized snapshot. */
  const startResync = useCallback((reason: string): Promise<void> => {
    const term = terminalRef.current;
    const id = ptyIdRef.current;
    const st = resyncRef.current;
    if (!term || !id) return Promise.resolve();
    const done = new Promise<void>((resolve) => st.resolvers.push(resolve));
    if (st.pending) return done; // in flight — piggyback on its settlement
    // P0-2 cooldown: a recent degrade means the daemon just failed us — do not
    // storm it with retries from polling reads. The pane stays dirty + marked
    // stale; the first trigger after the cooldown retries for real.
    if (Date.now() < st.degradedUntil) {
      console.log(`[wmux:reveal] ptyId=${id} mechanism=resync-degraded (cooldown, trigger=${reason})`);
      st.resolvers.splice(0).forEach((r) => r());
      return done;
    }
    beginResync(id, reason, false);
    // Timeout with bounded re-arm: the daemon serializes snapshot work behind
    // a global slot, so under concurrent dirty-pane reveals this pane's RPC
    // can legitimately wait several budgets before its replay even starts. A
    // fixed timer would abort mid-queue and the late replay would then arrive
    // on a settled pane (Codex P2). While the RPC is still in flight the
    // daemon is alive and working — re-arm instead of aborting, up to a hard
    // cap; a truly wedged daemon is caught by the RPC's own timeout, which
    // settles the promise and stops the re-arms.
    let rpcSettled = false;
    let timerRearms = 0;
    const armResyncTimer = () => {
      st.timer = setTimeout(() => {
        if (!rpcSettled && timerRearms < 3) {
          timerRearms++;
          armResyncTimer();
          return;
        }
        abortResync('timeout');
      }, RESYNC_TIMEOUT_MS);
    };
    armResyncTimer();
    const fallbackReconnect = () => {
      // The reconnect path never waits on the daemon's snapshot slot — stop
      // the timer re-arms so a hung reconnect aborts on the normal window.
      // No reveal-mechanism log here — a successful reconnect still settles
      // via completeResyncFromFlush, which emits exactly ONE mechanism event
      // (dirty-raw-fallback via the flag) so doctor never double-counts.
      rpcSettled = true;
      st.viaRawFallback = true;
      // #2398 — a repaint never starts a session left suspended, an exec or
      // supervised unit included (join-only).
      window.electronAPI.pty.reconnect(id, { promote: false, joinOnly: true }).then((res) => {
        if (!res?.success) abortResync(`reconnect-failed${res?.code ? `:${res.code}` : ''}`);
      }).catch((err: unknown) => {
        abortResync(`reconnect-error:${err instanceof Error ? err.message : String(err)}`);
      });
    };
    // Optional-chain style guard: a stale preload (packaged app updated under
    // a running renderer) may not expose resync yet.
    if (typeof window.electronAPI.pty.resync !== 'function') {
      fallbackReconnect();
      return done;
    }
    window.electronAPI.pty.resync(id, { scrollback: scrollbackLines }).then((res) => {
      rpcSettled = true;
      if (res?.success && res.mode === 'dead-snapshot') {
        paintDeadSnapshot(res.payloadBase64);
        return;
      }
      if (res?.success) {
        // snapshot | raw — the replay is in flight on the live pipe; the
        // flush-complete handler settles the resync (timeout still armed).
        st.mode = res.mode;
        return;
      }
      const code = res && !res.success ? res.code : 'no-response';
      if (code === 'legacy-daemon' || code === 'pipe-not-writable' || code === 'rpc-error' || code === 'local-mode') {
        console.log(`[wmux:hidden-retention] resync fallback to reconnect ptyId=${id} code=${code}`);
        fallbackReconnect();
        return;
      }
      // session-gone / serialize-unavailable: nothing better than the current
      // screen exists — degrade in place (status quo, never stuck).
      abortResync(`resync-failed:${code}`);
    }).catch(() => {
      rpcSettled = true;
      fallbackReconnect();
    });
    return done;
  }, [abortResync, beginResync, paintDeadSnapshot, scrollbackLines]);

  /** A resync main started (its daemon session pipe fell behind): hold the
   *  replay that is on its way exactly as for startResync, without asking for
   *  one. The flush-complete settles it; main's failure notice aborts it. One
   *  already pending (this terminal's own) takes main's replay as its own. */
  const armResync = useCallback((reason: string) => {
    const id = ptyIdRef.current;
    const st = resyncRef.current;
    if (!terminalRef.current || !id) return;
    if (st.pending) {
      // This terminal's own resync takes main's replay; the replay still
      // carries what the pane never got live.
      st.foldReplay = true;
      return;
    }
    beginResync(id, reason, true);
    // Main's re-flush may wait behind the daemon's snapshot slot like our own
    // (startResync re-arms up to four windows); this bound covers a notice
    // that never came.
    st.timer = setTimeout(() => abortResync('timeout'), RESYNC_TIMEOUT_MS * 4);
  }, [abortResync, beginResync]);

  /** Main's re-flush failed. Down the same ladder as startResync: a pipe or RPC
   *  failure re-attaches the pane (its fresh pipe starts caught up, and its
   *  attach flush settles this resync); anything else leaves the pane stale. */
  const failMainResync = useCallback((id: string, code: string) => {
    const st = resyncRef.current;
    if (!st.pending || !st.byMain) return;
    if (code !== 'pipe-not-writable' && code !== 'rpc-error' && code !== 'legacy-daemon') {
      abortResync(`main-resync-failed:${code}`);
      return;
    }
    st.viaRawFallback = true;
    window.electronAPI.pty.reconnect(id, { promote: false, joinOnly: true }).then((res) => {
      if (!res?.success) abortResync(`reconnect-failed${res?.code ? `:${res.code}` : ''}`);
    }).catch((err: unknown) => {
      abortResync(`reconnect-error:${err instanceof Error ? err.message : String(err)}`);
    });
  }, [abortResync]);

  const fit = useCallback(() => {
    const container = containerRef.current;
    if (!fitAddonRef.current || !terminalRef.current || !container) return;
    // An adoption's first fit runs once its layout and renderer are in.
    if (holdForAdopt()) return;
    // So does a revealed pane's whose WebGL build is queued: the release fits.
    if (revealHoldRef.current) return;
    // Or whose held output is still being parsed: the catch-up's end fits.
    if (revealCatchupRef.current) return;
    // Guard: skip fit entirely when the container is hidden (zero dimensions).
    // Calling fit() on a display:none element produces 0 cols/rows which
    // corrupts the xterm buffer and causes the "infinite copy downward" bug.
    if (container.offsetWidth === 0 || container.offsetHeight === 0) return;
    // #1255: skip sub-floor fits. A mid-split/restoring container can measure
    // small-but-nonzero; fit() would APPLY those columns to the buffer and
    // the reflow re-wraps the whole scrollback at that width — damage a later
    // correct fit does not undo. The ResizeObserver re-fires when the layout
    // settles, so skipping is self-healing.
    if (!proposedSafeDimensions(fitAddonRef.current, container)) return;
    try {
      fitAddonRef.current.fit();
      // This path fits and resizes too, so it settles any deferred debt (#747) —
      // otherwise the flag sticks and every later selection change re-runs a fit
      // that is already done.
      pendingFitRef.current = false;
      const currentPtyId = ptyIdRef.current;
      if (currentPtyId) {
        const { cols, rows } = terminalRef.current;
        // Never send 0-size resize to PTY — that corrupts the terminal buffer.
        if (cols > 0 && rows > 0) {
          sendResize(currentPtyId, cols, rows);
        }
      }
    } catch {
      // ignore fit errors during unmount
    }
  }, [ptyId, containerRef]);

  // === Labs wongtty switch: the engine this pane runs ========================
  // `paneEngine` follows uiSlice.terminalEngine, and the mount effect depends
  // on it: when it changes the old terminal is torn down and a new one built
  // with the other engine (the swap). A pane takes the change only when no IME
  // composition is in progress in it and no drag is active on a terminal
  // (engineDeferral.ts). It starts on the engine in use, so a restart builds
  // each pane once.
  const activeEngine = useStore((s) => s.terminalEngine);
  const [paneEngine, setPaneEngine] = useState<TerminalEngine>(() => useStore.getState().terminalEngine);
  // Set by the layout effect below when paneEngine changes, before the old
  // terminal's (passive) cleanup reads it; cleared by the new mount.
  const swapPendingRef = useRef<{ from: TerminalEngine; to: TerminalEngine; at: number } | null>(null);
  const swapCarryRef = useRef<SwapCarry | null>(null);
  // Local mode: the old terminal serialized ahead of the swap (R12).
  const transplantRef = useRef<Transplant | null>(null);
  // Set while a local-mode swap is under way: the mounted terminal's live pty
  // data goes here (the transplant's tail) instead of into the terminal.
  const divertLiveRef = useRef<PtyDataPayload[] | null>(null);
  // Set by the mounted terminal: its live pty data path, which a local capture
  // the switch made pointless hands the diverted output back to; and what
  // takes the unfinished escape sequence the stream stopped inside when the
  // divert began (parsed: the terminal holds it in its parser; held: not
  // written yet), so it leads the new terminal's tail instead of being cut.
  const routeLiveRef = useRef<((payload: PtyDataPayload) => void) | null>(null);
  const takeUnfinishedRef = useRef<(() => { parsed: string; held: string }) | null>(null);
  // Settles when the mounted terminal's `.txt` scrollback restore has been
  // written (or failed), with the output held behind it routed: a local-mode
  // swap serializes the terminal only after that.
  const restoreSettledRef = useRef<Promise<void>>(Promise.resolve());
  // The engine the mounted terminal was built by, and whether its swap
  // repaint is still in flight: together, whether this pane is settled (R17).
  const instanceEngineRef = useRef<TerminalEngine | null>(null);
  const swapRepaintPendingRef = useRef(false);
  // An xterm.js terminal an engine swap built while hidden: its first reveal
  // loads WebGL before it fits (see the mount effect).
  const swapWebglOnRevealRef = useRef(false);
  const composingRef = useRef(false);
  // Unfocused redraw cap inputs. A pane under the pointer is one the user may
  // be scrolling, selecting in or reading closely; DOM focus inside it is
  // where keystrokes land even before the store's active pane follows.
  const isFocusedRef = useRef(options.isFocused);
  isFocusedRef.current = options.isFocused;
  const pointerInsideRef = useRef(false);
  const domFocusRef = useRef(false);
  const releaseCappedOutput = () => {
    const terminal = terminalRef.current;
    if (terminal) releaseCappedTerminalOutput(terminal);
  };
  useEffect(() => {
    if (options.isFocused) releaseCappedOutput();
  }, [options.isFocused]);
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const onEnter = () => { pointerInsideRef.current = true; releaseCappedOutput(); };
    const onLeave = () => { pointerInsideRef.current = false; };
    const onFocusIn = () => { domFocusRef.current = true; releaseCappedOutput(); };
    const onFocusOut = (e: FocusEvent) => {
      if (!(e.relatedTarget instanceof Node && container.contains(e.relatedTarget))) domFocusRef.current = false;
    };
    container.addEventListener('pointerenter', onEnter);
    container.addEventListener('pointerleave', onLeave);
    container.addEventListener('focusin', onFocusIn);
    container.addEventListener('focusout', onFocusOut);
    return () => {
      container.removeEventListener('pointerenter', onEnter);
      container.removeEventListener('pointerleave', onLeave);
      container.removeEventListener('focusin', onFocusIn);
      container.removeEventListener('focusout', onFocusOut);
    };
  }, [containerRef]);
  const mountedRef = useRef(true);
  const prevPaneEngineRef = useRef(paneEngine);
  const updateEnginePending = useCallback(() => {
    const instance = instanceEngineRef.current;
    const pending = instance !== null && (instance !== useStore.getState().terminalEngine || swapRepaintPendingRef.current);
    setEnginePending(webglTokenRef.current, pending);
  }, []);
  useLayoutEffect(() => {
    if (prevPaneEngineRef.current === paneEngine) return;
    swapPendingRef.current = { from: prevPaneEngineRef.current, to: paneEngine, at: performance.now() };
    prevPaneEngineRef.current = paneEngine;
  }, [paneEngine]);
  useEffect(() => {
    ensureEngineController();
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      setEnginePending(webglTokenRef.current, false);
      transplantRef.current = null;
      divertLiveRef.current = null;
    };
  }, []);
  // IME composition in this pane (the textarea's events bubble to the container).
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const onStart = () => { composingRef.current = true; };
    const onEnd = () => { composingRef.current = false; };
    container.addEventListener('compositionstart', onStart, true);
    container.addEventListener('compositionend', onEnd, true);
    return () => {
      container.removeEventListener('compositionstart', onStart, true);
      container.removeEventListener('compositionend', onEnd, true);
    };
  }, [containerRef]);
  useEffect(() => {
    updateEnginePending();
    if (activeEngine === paneEngine) return;
    const target = activeEngine;
    const container = containerRef.current;
    // The render that swaps must not see the old terminal in terminalInstance:
    // the new mount's closures keep that render's scope, and with it the old
    // terminal (and for wongtty, its whole module), as long as the mount lives.
    const swapTo = () => {
      setTerminalInstance(null);
      setPaneEngine(target);
    };
    const deferral = createEngineDeferral({
      isComposing: () => composingRef.current,
      isDragging: isTerminalDragActive,
      subscribeUnblock: (retry) => {
        // Bubble phase: the drag guard's capture listener has cleared its flag by then.
        const onUp = () => retry();
        // A task later: xterm.js sends the committed text from a timer it
        // arms in its own compositionend listener, and a swap now would
        // dispose the terminal (and its onData) before that timer runs.
        let composed: ReturnType<typeof setTimeout> | null = null;
        const onComposed = () => {
          if (composed === null) composed = setTimeout(() => { composed = null; retry(); }, 0);
        };
        container?.addEventListener('compositionend', onComposed);
        document.addEventListener('mouseup', onUp);
        return () => {
          if (composed !== null) clearTimeout(composed);
          container?.removeEventListener('compositionend', onComposed);
          document.removeEventListener('mouseup', onUp);
        };
      },
      apply: () => {
        const term = terminalRef.current;
        const id = ptyIdRef.current;
        // A local capture is already under way (the switch flipped back and
        // forth while it waited): it moves this pane to the other engine
        // itself, and a second one would take the live output it is holding.
        if (divertLiveRef.current) return;
        // A daemon session is replayed into the new terminal (pty.resync);
        // only a local one has to be carried over from the old terminal.
        if (!term || !id || isDaemonModeActive() || transplantRef.current) {
          swapTo();
          return;
        }
        // R12: no daemon ring to replay. The old terminal's live data is
        // diverted, and the terminal serialized once everything handed to it
        // has parsed; what arrives meanwhile is kept for the new terminal (the
        // tail), so every byte lands there exactly once. Once started the swap completes, even
        // if the switch flips back meanwhile (that is another swap).
        // A `.txt` restore still loading lands in the old terminal first; the
        // output held behind it goes to the tail.
        const tail: PtyDataPayload[] = [];
        divertLiveRef.current = tail;
        const unfinished = takeUnfinishedRef.current?.() ?? { parsed: '', held: '' };
        // The module this capture heads for stays loaded until it is done.
        const unhold = target === 'wongtty' ? holdWongtty() : () => undefined;
        void restoreSettledRef.current.then(() => {
          if (terminalRef.current !== term) return false;
          try { flushTerminalOutput(term); } catch { /* disposed: serialize below fails soft */ }
          return awaitParseBarrier(term);
        }).then(() => {
          // A remount took this pane meanwhile: its new terminal owns the pipe.
          if (!mountedRef.current || terminalRef.current !== term) return;
          // The switch flipped back while the capture waited: the pane stays
          // on its engine, and the output held for the new terminal is its.
          const engine = useStore.getState().terminalEngine;
          if (engine === engineOf(term)) {
            if (divertLiveRef.current !== tail) return;
            divertLiveRef.current = null;
            console.log(`[wmux:engine-swap] ptyId=${id} capture dropped: the switch flipped back to ${engine}`);
            const route = routeLiveRef.current;
            if (unfinished.held) route?.({ data: unfinished.held, replay: false });
            for (const payload of tail) route?.(payload);
            return;
          }
          // The snapshot ends where the stream stopped; an escape sequence it
          // stopped inside goes to the head of the tail, after anything the
          // new terminal writes between them (kitty flags). The same array:
          // output keeps arriving in it until the new terminal is mounted.
          const { complete, pending } = splitIncompleteEscape(serializeForTransplant(term, useStore.getState().scrollbackLines) ?? '');
          const head = (pending || unfinished.parsed) + unfinished.held;
          if (head) tail.unshift({ data: head, replay: false });
          transplantRef.current = { ptyId: id, snapshot: complete, tail };
          setTerminalInstance(null);
          setPaneEngine(engine);
        }).finally(unhold);
      },
    });
    deferral.request();
    return () => deferral.cancel();
  }, [activeEngine, paneEngine, containerRef, updateEnginePending]);

  // #1280 — publish this terminal's identity and chord ownership on the DOM,
  // so the document-level Rich Input listener can tell WHICH terminal a
  // keydown came from. Without it that gate fired for any terminal's keydown
  // and toggled the popover on the active leaf: pressing Ctrl+G in the
  // floating pane opened Rich Input over a background pane while the floating
  // pty got nothing (live dogfood on b4135076).
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    if (!ptyId) {
      container.removeAttribute(TERMINAL_PTY_ATTR);
      container.removeAttribute(COMPOSE_OWNER_ATTR);
      return;
    }
    container.setAttribute(TERMINAL_PTY_ATTR, ptyId);
    if (ownsComposeShortcut) container.setAttribute(COMPOSE_OWNER_ATTR, '');
    else container.removeAttribute(COMPOSE_OWNER_ATTR);
    return () => {
      container.removeAttribute(TERMINAL_PTY_ATTR);
      container.removeAttribute(COMPOSE_OWNER_ATTR);
    };
  }, [ptyId, ownsComposeShortcut, containerRef]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || !ptyId) return;

    // #582: Install the global drag listeners when a terminal mounts — BEFORE
    // the user can start a selection/mouse-tracking drag on it. Previously the
    // only call site was the cleanup path (isTerminalDragActive), installed
    // lazily, which meant the FIRST drag→remount after startup ran before the
    // mousedown listener existed: the drag was missed, the flag read false, and
    // dispose fired immediately — the exact race this guard exists to close.
    // Idempotent (guarded by _dragListenersInstalled), so only the first mount
    // pays the addEventListener cost.
    _ensureDragListeners();

    // #1002: a pane-tree restructure (split, drag-move, sibling collapse)
    // unmounts and remounts this leaf inside ONE React commit. If the previous
    // mount parked its terminal on the way out, take it back instead of
    // building a fresh one — the buffer, the screen and the scroll position
    // come with it, so there is no ring-buffer replay for the user to watch.
    // Labs wongtty switch: is this mount an engine swap (paneEngine changed)?
    // The old terminal's cleanup left what the new one needs (SwapCarry).
    swapPendingRef.current = null;
    swapRepaintPendingRef.current = false;
    let carry = swapCarryRef.current;
    swapCarryRef.current = null;
    if (carry && carry.ptyId !== ptyId) carry = null;
    divertLiveRef.current = null;

    // A parked terminal of the other engine is disposed, not adopted (R6).
    const adopted = adoptTerminal(ptyId, (parked) => engineOf(parked) === paneEngine);
    adoptedAtMountRef.current = adopted !== null;
    adoptFitPendingRef.current = adopted !== null;
    console.log(`[wmux:pane-adopt] ptyId=${ptyId} mount=${adopted ? 'adopted' : 'fresh'}`);

    // wongtty failed to build or open this pane: every pane goes back to
    // xterm.js (the controller), and the xterm.js mount that follows takes
    // this one's carry. Without one (a first mount), a daemon pane takes a
    // bare carry so it still repaints the session (its reattach ran against
    // no terminal); a local one mounts fresh, `.txt` restore included.
    const failWongttyMount = (err: unknown) => {
      console.warn(`[wmux:engine-swap] ptyId=${ptyId} wongtty could not build this pane; every pane uses xterm.js`, err);
      swapCarryRef.current = carry ?? (isDaemonModeActive() ? {
        ptyId, from: 'wongtty', to: 'xterm', at: performance.now(), cols: 0, rows: 0, fromBottom: 0, focused: false,
        keyboard: INITIAL_REMOTE_KEYBOARD_STATE, kittyFlags: 0, bufferType: 'normal', restoreBookmarks: null, transplant: null, fallback: null,
      } : null);
      failEngine(err);
    };
    const wongtty = adopted || paneEngine !== 'wongtty' ? null : loadedWongtty();
    if (!adopted && paneEngine === 'wongtty' && !wongtty) {
      // The switch went off while this swap was on its way (and the module
      // was let go): no failure, the swap back to xterm.js, already
      // requested, builds the pane and takes the carry.
      if (useStore.getState().terminalEngine !== 'wongtty') {
        swapCarryRef.current = carry;
        return;
      }
      failWongttyMount(new Error('wongtty is not loaded'));
      return;
    }
    const TerminalClass = (wongtty?.Terminal ?? Terminal) as typeof Terminal;
    let terminal: Terminal;
    try {
    terminal = adopted ? adopted.terminal : new TerminalClass({
      // A fixed grid is applied at construction, before the first byte of the
      // pane's screen is parsed — a TUI frame parsed at 80x24 and reflowed
      // later is not repaired by any resize. An engine swap builds at the old
      // terminal's size, so the pty sees no resize.
      ...(fixedGeometryRef.current ? { cols: fixedGeometryRef.current.cols, rows: fixedGeometryRef.current.rows } : carry && carry.cols > 0 ? { cols: carry.cols, rows: carry.rows } : {}),
      cursorBlink: CURSOR_BLINK && isVisibleRef.current,
      cursorStyle: terminalCursorStyle,
      fontSize: terminalFontSize,
      scrollback: scrollbackLines,
      scrollOnUserInput: false,
      fontFamily: terminalFontFamilyCss(terminalFontFamily),
      theme: xtermTheme,
      minimumContrastRatio,
      allowProposedApi: true,
      // xterm's accessibility tree (a live region and a row mirror), only
      // while a screen reader is on (utils/screenReader.ts).
      screenReaderMode: screenReaderOn(),
      // Kitty keyboard protocol: xterm answers `CSI ? u` and encodes keys for
      // a pane that pushed flags. Desktop only, not on Windows (see
      // kittyKeyboardForHost).
      vtExtensions: { kittyKeyboard: kittyKeyboardForHost(window.electronAPI as unknown as KittyHost) },
      // #1437: when the foreground app enables mouse tracking (Claude Code
      // does around its input box), a plain drag goes to the app and nothing
      // gets selected. Off macOS, xterm forces a selection on Shift+drag; on
      // macOS it only does so for Option+drag, and only with this flag on —
      // without it a Mac user has no way to select in such a pane. Cost: on
      // macOS, Option+drag no longer does column selection (iTerm2 makes the
      // same trade). Option+click-to-move-cursor stays at shell prompts; see
      // installAltClickTrackingGuard for why it is off under mouse tracking.
      macOptionClickForcesSelection: true,
      // Enable xterm 6's Windows-aware ConPTY handling. ConPTY emits spurious
      // row-change events on resize; on a build where the reflow path is taken
      // that logic suppresses them, which in turn keeps SelectionService from
      // unconditionally clearing the user's selection mid-drag. Which path a
      // machine takes now depends on its build number (below), so on Windows 10
      // that suppression is NOT in play and the deferred-fit guard behind
      // `claimFit` is what holds the selection through a resize.
      // macOS/Linux PTY는 ConPTY가 아니므로 이 reflow 경로를 켜면 오히려
      // focus/resize 시 줄바꿈이 어긋나 글자가 깨진다(좌측 팬 garble). win32 한정.
      //
      // The build number is READ, not assumed. xterm switches on 21376 twice —
      // reflow is enabled only at `>= 21376` (Buffer `_isReflowEnabled`) and the
      // legacy ConPTY wrapping heuristics only at `< 21376` (CoreTerminal
      // `_handleWindowsPtyOptionChange`) — so a hardcoded 21376 declared every
      // Windows install to be modern ConPTY. On Windows 10 (19045 is still in
      // the field; #897's reporter is on it) that turns reflow on and the
      // compensation off, and lines misalign on resize.
      //
      // Null means "could not read it" — off Windows, or a version string that
      // did not parse. Leaving the field out then is deliberate: xterm falls
      // back to reflow-enabled, which is exactly the behaviour this code had
      // before, so an unreadable version changes nothing rather than flipping
      // every install to the opposite branch.
      //
      // #910/#1932: when the PTY is running against the bundled conpty.dll
      // (decided by the SAME predicate the spawn sites use — see
      // xtermWindowsBuildNumber), report a modern build: reflow behaviour
      // comes from OpenConsole, not the kernel, so 22621 is a capability
      // token here, not an OS claim.
      // The daemon's restore snapshot takes the same value (ManagedSession.windowsPty).
      ...(window.electronAPI.platform === 'win32'
        ? { windowsPty: xtermWindowsPty(window.electronAPI.platform, window.electronAPI.windowsBuildNumber) }
        : {}),
    });
    } catch (err) {
      if (!wongtty) throw err;
      failWongttyMount(err);
      return;
    }
    const wongttyModule = isWongttyTerminal(terminal) ? loadedWongtty() : null;
    instanceEngineRef.current = engineOf(terminal);
    container.dataset.terminalEngine = instanceEngineRef.current;

    // #1014: xterm keeps parsing while the pane is parked and adopted into a
    // new React mount. Share the mute with the terminal instance so an
    // in-flight replay cannot become live-authorized during that handoff.
    replayMuteRef.current = getTerminalReplayMute(terminal);

    // An adopted terminal was built under the state of its first mount; take
    // the current one before the IME residue guard below reads the option.
    syncScreenReaderMode(terminal, screenReaderOn());

    // #1792: a TUI agent killed mid-run leaves mouse / focus reporting armed,
    // and the shell that takes the prompt back gets every report as typed
    // junk. The guard watches this pane's own OSC 133 prompt marks and clears
    // those modes terminal-side once the shell owns the pane again. Once per
    // terminal, not per mount: an adopted terminal keeps the state it folded.
    // #1794: on the desktop the reset also waits for process truth, so a TUI
    // still alive behind the prompt (background launch, Ctrl+Z) keeps its
    // mouse. Each mount binds its own probe (an adopting mount replaces it).
    // The browser build (wmux web, the only one exposing `hostPlatform`) has
    // no process-truth channel (`pty.resources` is denied there), so it keeps
    // the prompt-mark-only behaviour, like the phone page and the mirror.
    const hasProcessTruth = typeof (window.electronAPI as { hostPlatform?: unknown }).hostPlatform !== 'function';
    // A replayed `?1004h` makes xterm answer with a focus report on the spot;
    // nothing running asked for it, so the guard drops that one answer while
    // stored output is being parsed (the same mute the OSC 52 bridge reads).
    const promptModeGuard = installShellPromptModeReset(terminal, {
      isReplaying: () => isReplayMuted(replayMuteRef.current),
      ...(hasProcessTruth ? { isForegroundGone: paneForegroundProbe(ptyId, window.electronAPI.pty) } : {}),
    });

    // wongtty takes only its own fit and search addons. Its FitAddon has no fixed
    // geometry: such a pane fits its container (trial gap).
    const fitAddon = wongttyModule
      ? (new wongttyModule.FitAddon() as unknown as FitAddon)
      : fixedGeometryRef.current
      ? new FixedGeometryFitAddon(() => fixedGeometryRef.current)
      : new FitAddon();
    const searchAddon = wongttyModule ? (new wongttyModule.SearchAddon() as unknown as SearchAddon) : new SearchAddon();
    // Smart link routing (X3): localhost URLs open in the embedded browser
    // pane, external ones in the system browser; Ctrl/Cmd+click inverts, and
    // Ctrl/Cmd+Shift+click opens a new browser tab (#2140). The ptyId
    // identifies the owning workspace (multiview-safe reverse lookup).
    const activateTerminalUrl = (event: MouseEvent, uri: string) => {
      // #2901: xterm activates a link on mouseup of any button; only a left
      // click opens one.
      if (event.button !== 0) return;
      const newTab = (event.ctrlKey || event.metaKey) && event.shiftKey;
      // Shift also extends xterm's selection on that click. Drop it, which also
      // cancels the debounced copy-on-select before it overwrites the clipboard.
      if (newTab) terminal.clearSelection();
      openTerminalUrl(uri, {
        modifierHeld: event.ctrlKey || event.metaKey,
        newTab,
        ptyId: ptyIdRef.current || undefined,
      });
    };
    // Rebind adopted terminals too, so the callback uses the current pane ref.
    terminal.options.linkHandler = createOsc8LinkHandler(
      activateTerminalUrl,
      'local',
      undefined,
      (_event, uri) => openTerminalPath(uri, undefined, true),
      () => terminal.clearSelection(),
    );
    // wongtty takes only its built-in WebLinksAddon (the same addon, ported).
    const webLinksAddon = wongttyModule ? (new wongttyModule.WebLinksAddon(activateTerminalUrl) as unknown as WebLinksAddon) : new WebLinksAddon(activateTerminalUrl);
    terminal.loadAddon(fitAddon);
    terminal.loadAddon(searchAddon);
    // Main-side validation in shell.handler.openPath is the security
    // boundary; the renderer regexes are only a UX filter.
    const openWithOs = (filePath: string): void => {
      void window.electronAPI.shell.openPath(filePath).then((result) => {
        // Main-side outcomes:
        //   • ok=true → opened cleanly, nothing to surface
        //   • error='BLOCKED_EXTENSION' → security gate refused (.exe etc.)
        //   • error='BLOCKED_SENSITIVE' → a credential location the viewer
        //     refuses too; nothing was opened or revealed
        //   • error='NOT_FOUND' → the path does not exist; nothing revealed
        //   • error=<message> → openPath failed (no handler, permission denied);
        //     main already revealed the parent folder via showItemInFolder
        // The toast tells the user *why* their click landed on a folder
        // instead of opening the file — otherwise it reads as a no-op.
        if (!result || result.ok) return;
        showOpenPathToast(
          result.error === 'BLOCKED_EXTENSION'
            ? 'terminal.openPathBlocked'
            : result.error === 'BLOCKED_SENSITIVE'
              ? 'terminal.openPathProtected'
              : result.error === 'NOT_FOUND'
                ? 'terminal.openPathNotFound'
                : 'terminal.openPathFailed',
        );
      }).catch((err: unknown) => {
        // IPC-level rejection (validation throw: non-string, NUL byte,
        // not absolute, length cap). These are developer-visible bugs
        // rather than user-actionable failures — log only.
        console.warn('[useTerminal] openPath failed:', err);
      });
    };
    // Path and `file:` clicks open in a wmux tab by default (setting
    // terminalOpenFileLinksIn); the OS opener stays the fallback.
    const openTerminalPath = (filePath: string, location?: PathLocation, viewerOnly = false): void => {
      void openTerminalFileLink(filePath, location, ptyIdRef.current || undefined, {
        openWithOs,
        onFailure: (reason) => showOpenPathToast(FAILURE_TOAST[reason]),
        viewerOnly,
      }).catch((err: unknown) => {
        console.warn('[useTerminal] open file link failed:', err);
      });
    };
    // Claude Code wraps long lines itself (cursor move + indent), so a URL or
    // path it wraps lands on two unrelated rows. This provider joins them. It
    // is registered before WebLinksAddon and the path provider on purpose:
    // xterm prefers the earliest provider and drops later links that overlap
    // its link, which retires their cut-off first-row links.
    const hardWrappedLinkDisposable = terminal.registerLinkProvider(
      createHardWrappedLinkProvider(terminal, {
        getAgentSlug: () => {
          const id = ptyIdRef.current;
          return id ? useStore.getState().surfaceAgent[id]?.slug : undefined;
        },
        activateUrl: activateTerminalUrl,
        openPath: openTerminalPath,
        platform: window.electronAPI.platform,
      }),
    );
    terminal.loadAddon(webLinksAddon);
    // #1641: sixel / iTerm2 inline images. Bound to the terminal instance (an
    // adopted terminal keeps its addon and images), attached here — before the
    // replay below is parsed — and re-synced by the setting effect.
    syncInlineImages(terminal, useStore.getState().inlineImagesEnabled);
    // Path link provider — Ctrl+click an absolute filesystem path to open
    // it in Explorer / Finder. Coexists with WebLinksAddon (URLs); the two
    // detect disjoint token shapes so a single span never claims both.
    const pathLinkDisposable = terminal.registerLinkProvider(
      createPathLinkProvider(terminal, openTerminalPath, window.electronAPI.platform),
    );

    // OSC 52 clipboard-write bridge. Full-screen TUI apps (Claude Code, vim,
    // tmux, neovim) grab the mouse, so a drag no longer leaves an xterm-native
    // selection; when the user copies, the app emits OSC 52 asking the terminal
    // to set the clipboard. xterm disables OSC 52 by default (its read half
    // leaks clipboard contents), so without this the request is silently dropped
    // — the app says "copied" but the system clipboard never changes. We open
    // the WRITE half only (decodeOsc52Write refuses reads/clears/oversize) and
    // route through the existing clipboard IPC (1 MB cap + lock handling).
    const osc52Disposable = terminal.parser.registerOscHandler(52, createOsc52Handler({
      // Replayed bytes are stored output, not a request — see writeReplayed().
      isReplaying: () => isReplayMuted(replayMuteRef.current),
      writeClipboard: (text) => {
        void window.clipboardAPI.writeText(toPlatformClipboardText(text, window.electronAPI?.platform)).catch(() => {
          // OSC 52 is fire-and-forget from the app's view (it already drew its
          // own "copied" UI); a size-cap/lock rejection has no app-visible
          // channel, so swallow it rather than surfacing a wmux toast the user
          // didn't trigger.
        });
      },
    }));
    if (adopted) {
      // Adoption is a DOM move, not an open(): xterm keeps its element, and
      // re-opening would rebuild the screen we are trying to preserve. The
      // element is detached at this point (React removed the old container
      // before flushing passive effects), so appending is all that is left.
      container.appendChild(adopted.element);
      // The previous mount's glyphRepaint scheduler died with its cleanup —
      // taking any still-armed settle-verify with it — and this mount's fresh
      // scheduler has no history, so a pane restructured right after a stream
      // settled (split/drag within ~2s of output ending) would carry a raced
      // final raster with no self-repair left (#1002 adopt path). One
      // full-range refresh heals it for exactly the cost the verify would
      // have paid.
      try {
        terminal.refresh(0, terminal.rows - 1);
      } catch {
        // terminal may already be disposed — teardown owns cleanup
      }
    } else {
      // Activate Unicode 11 width tables — required for correct CJK / emoji
      // width. Without this, xterm defaults to v6 and TUI apps that use cursor
      // positioning (Claude Code, vim, etc.) collide frames over Korean text.
      // Shared with the daemon's snapshot terminals through this helper; if the
      // two sides ever measure differently, a restored snapshot paints
      // cell-shifted against the live screen.
      applyUnicodeWidthModel(terminal);
      holdNewXtermReplies(terminal);
      try {
        terminal.open(container);
      } catch (err) {
        if (!wongttyModule) throw err;
        // A wongtty pane that cannot open (no WebGL2 context left, say) must not
        // reach React's error boundary: drop it and fall back (R13).
        disposeTerminalReplayMute(terminal);
        try { terminal.dispose(); } catch { /* half-built */ }
        terminal.element?.remove();
        instanceEngineRef.current = null;
        delete container.dataset.terminalEngine;
        failWongttyMount(err);
        return;
      }
    }
    // Grok lives on the alt screen, where xterm has no scrollback and turns the
    // wheel into Up/Down — which Grok's prompt-focused view reads as history,
    // not conversation scroll. PageUp/PageDown is what Grok documents instead.
    // Deliberately NOT applied to every fullscreen TUI: arrows are the correct
    // wheel behaviour in vim, less and htop, so the gate below asks who is
    // actually running in this pane, on every event (the answer changes as the
    // user starts and exits programs).
    const detachAltScreenWheel = attachAltScreenWheel(
      terminal,
      container,
      (seq) => {
        const id = ptyIdRef.current;
        if (id) window.electronAPI.pty.write(id, seq);
      },
      () => {
        const id = ptyIdRef.current;
        if (!id) return false;
        const slug = useStore.getState().surfaceAgent[id]?.slug;
        return slug !== undefined && PAGE_SCROLL_AGENTS.has(slug);
      },
    );
    // The scrollbar is forced visible only while there is scrollback (globals.css).
    const detachScrollbarVisibility = attachScrollbarVisibility(terminal, container);

    // xterm 자체 네이티브 'paste' 리스너(terminal.element/textarea에 직접 붙어있음)가
    // 아래 Cmd+V/Ctrl+V/Ctrl+Shift+V 핸들러와 겹칠 때만 캡처 단계에서 차단한다. wmux는
    // Menu.setApplicationMenu()를 호출하지 않아 Electron 기본 메뉴가 깔리는데, macOS는
    // Cmd+V가 NSMenu key equivalent로 처리되어 keydown의 preventDefault()로도 못 막는다
    // — 그 결과 xterm 자체 paste 경로와 아래 커스텀 비동기 IPC 경로가 같은 pty에 동시에
    // 써서 붙여넣기 앞부분이 유실/손상되는 레이스가 생긴다. 이 레이스는 macOS 한정이다:
    // 독립 리서치 2패스(Electron/Chromium 소스·공식 문서·GitHub 이슈 1차 출처)로 확인.
    // Windows/Linux는 액셀러레이터 디스패치가 렌더러 우선이라 preventDefault로 억제되고,
    // Electron 기본 paste role이 registerAccelerator:false(Electron 소스 lib/browser/api/
    // menu-item-roles.ts)라 Ctrl+V 라벨이 OS 단축키로 등록조차 안 된다 → 여기서 레이스할
    // 두 번째 네이티브 writer 자체가 존재하지 않는다(이전 주석의 "이론상 플랫폼 무관하게
    // 방어" 추정은 오답이었다). 오히려 Linux에서 이 가드를 켜두면 X11 middle-click
    // PRIMARY-selection 붙여넣기(Chromium이 진짜 DOM 'paste'를 쏨)를 CLIPBOARD paste와
    // 구분 못 해 300ms 창 안에서 잘못 취소하는 오검출 위험이 생긴다(clipboardChunk.ts도
    // middle-click은 xterm onData로 무방해 통과한다고 가정). 그래서 아래 등록을 isMac으로
    // 게이트한다. 또 macOS에서도 무조건 차단하면 안 된다 — 메뉴바 Edit>Paste를 마우스로
    // 클릭하거나 VoiceOver/UI 자동화가 keydown 없이 합성 paste 이벤트만 보내는 경로는 아래
    // keydown 핸들러가 전혀 안 돌기 때문에 xterm 자체 파이프라인이 유일한 처리 경로다
    // (팀 리뷰 발견: 무조건 차단하면 그 경로가 조용히 무동작해진다). 그래서 keydown 핸들러가
    // 막 시작한 직후(NATIVE_PASTE_RACE_WINDOW_MS 이내)에만 "레이스 중"으로 보고 차단하고,
    // 그 밖의 native paste는 그대로 흘려보내 xterm 자체 처리에 맡긴다. 윈도우 크기는 이
    // 파일의 기존 RIGHT_CLICK_PASTE_SUPPRESS_MS와 동일한 관례(최근 이벤트 판별용 300ms)를 따른다.
    const isMac = window.electronAPI?.platform === 'darwin';
    // The platform xterm tests for its Windows AltGr rule (#2136): the
    // browser's, which is also right for the browser build on a Windows PC.
    const xtermIsWindows = navigator.platform.startsWith('Win');
    // The browser build (wmux web) pastes through the browser's own paste
    // event: its clipboard bridge cannot read the clipboard outside a secure
    // context, and xterm's paste handler already brackets the text. The
    // desktop preload never sets this, so the desktop keeps its IPC paste.
    const nativePaste = (window.clipboardAPI as { nativePaste?: boolean } | undefined)?.nativePaste === true;
    let lastPasteKeydownAt = 0;
    const NATIVE_PASTE_RACE_WINDOW_MS = 300;
    const blockNativePaste = (e: Event): void => {
      if (Date.now() - lastPasteKeydownAt > NATIVE_PASTE_RACE_WINDOW_MS) return;
      e.preventDefault();
      e.stopPropagation();
    };
    // macOS 한정 게이트: 레이스(NSMenu key equivalent)는 여기서만 발생한다. Windows/Linux엔
    // 레이스할 두 번째 네이티브 writer가 없고(Electron paste role registerAccelerator:false),
    // Linux는 middle-click PRIMARY-selection paste 오검출 위험까지 있어 등록에서 제외한다.
    if (isMac) { container.addEventListener('paste', blockNativePaste, true); }
    // #1437: Option+drag now forces a selection under mouse tracking, so a
    // short Option+click would reach xterm's click-to-move-cursor and type
    // arrow keys into the app. Keep that feature to shell prompts.
    const detachAltClickGuard = installAltClickTrackingGuard(container, terminal);
    // #1947: a plain left-drag selects even while the app tracks the mouse
    // (Codex enables ?1003 at startup); a plain click still reaches the app.
    // Installed after the alt-click guard so the guard still sees every press,
    // including the replayed Option+mousedown. The setting is read per press.
    // An agent with its own drag selection (Claude Code) keeps the drag.
    const paneAgentSelectsOnDrag = (): boolean => {
      const id = ptyIdRef.current;
      return agentSelectsOnDrag(id ? useStore.getState().surfaceAgent[id]?.slug : undefined);
    };
    const detachPlainDragSelect = installPlainDragSelect(container, terminal, {
      isEnabled: () => useStore.getState().plainDragSelectEnabled && !paneAgentSelectsOnDrag(),
      isMac,
    });
    // #2293: the wheel keeps going to a mouse-tracking fullscreen app (Codex),
    // which clears the selection; say why once per pane. Claude Code keeps its
    // own selection while it scrolls, so it is left out.
    const detachWheelSelectionHint = installWheelClearsSelectionHint(container, terminal, {
      paneId: () => ptyIdRef.current ?? null,
      isExempt: paneAgentSelectsOnDrag,
      show: () => showMouseOwnedHintToast(ALT_WHEEL_SELECTION_HINT_KEYS, 6000),
    });

    // Issue #167: keep the hidden IME textarea empty while idle. xterm only
    // clears it on blur, so IME-committed text accumulates there after it was
    // already sent to the PTY, and external field-replacing injectors (voice
    // IME like AutoGLM) "replace" that residue with destructive results — the
    // forwarded DELs wipe the user's already-typed line. Upstream:
    // xtermjs/xterm.js#6012. Gated off under screenReaderMode, where xterm
    // intentionally retains the text until blur for announcement (on only
    // while a screen reader is on).
    // Off by default since v3.1.1: the wipe is a programmatic mutation of the
    // IME-owned textarea, and it is the prime suspect for the field-reported
    // "input dead until remount" 229-claim storms on Korean Windows (the
    // exact trigger is machine-dependent and did not reproduce locally). The
    // AutoGLM-style voice-injector protection it provides is opt-in via
    // Settings → Terminal. Read once at terminal creation, like the other
    // constructor-time options.
    let imeResidueGuard = (terminal.options.screenReaderMode || !useStore.getState().imeResidueGuardEnabled)
      ? null
      : attachImeResidueGuard(terminal);
    // A screen reader turning on or off while mounted flips the mode, and the
    // guard with it (screenReaderMode.ts). Unsubscribed in the cleanup, which
    // runs on a park too.
    const unfollowScreenReader = followScreenReader(terminal, {
      on: screenReaderOn,
      subscribe: subscribeScreenReader,
      guardSettingOn: () => useStore.getState().imeResidueGuardEnabled,
      guard: {
        attached: () => imeResidueGuard !== null,
        attach: () => { imeResidueGuard = attachImeResidueGuard(terminal); },
        detach: () => { imeResidueGuard?.dispose(); imeResidueGuard = null; },
      },
    });

    // Dead-input self-healing (always on): if the IME claim-storm signature
    // shows up — consecutive keyCode-229 keydowns across distinct keys with
    // zero composition activity — resync the IME context with a blur/refocus
    // (the same thing a remount does) and tell the user what happened.
    const imeStormGuard = attachImeStormGuard(terminal, {
      onRecover: ({ count, codes }) => {
        console.error(
          `[wmux:ime] keydown-229 claim storm on pty=${ptyId} (${count} keys: ${codes.join(', ')}) — IME context resynced via blur/refocus`,
        );
        useStore.getState().pushToast({ message: t('terminal.imeInputRecovered'), level: 'info' });
      },
    });

    // #1361: keep a byte we write ourselves behind an IME commit that is still
    // in flight. Chromium ends the composition before delivering a key it does
    // not consume, and xterm's CompositionHelper then sends the composed text
    // from a `setTimeout(…, 0)` — so a synchronous write from the custom key
    // handler overtakes it and the newline lands in front of the last Korean
    // syllable. See terminal/compositionCommitGate.ts.
    const compositionCommitGate = attachCompositionCommitGate(terminal);

    // #874/#942: keep the IME candidate window on the cursor. xterm anchors
    // its hidden helper textarea at the ybase-relative cursor row while the
    // renderer paints the cursor at the ydisp-relative one, so a scrolled-up
    // viewport offsets the candidate window by exactly that many rows, and the
    // composition path re-anchors on every keystroke so the window chases the
    // TUI's cursor while an agent streams. The pin covers the textarea only;
    // the inline preedit box follows the live cursor (#942, Korean IME draws
    // its composition inline with no candidate window). See
    // terminal/imeAnchor.ts.
    // Neither issue could be reproduced locally (no CJK IME on the dev boxes),
    // so the anchor reports what it corrected and a reporter's log tells us
    // whether any offset survives. Start records fire per composition;
    // update/end records only when a correction changed mid-composition
    // (#942's field log was all zeros because the drag developed after the
    // start-only diagnostic had fired). Capped: the first few are all anyone
    // needs to diagnose, and the cap keeps it from filling main-*.log for the
    // rest of the session. Budgeted per phase so one long composition's
    // update/end records cannot burn the start budget (or vice versa) and
    // silence the diagnostic for the rest of the session.
    // Remove the whole diagnostic once #874/#942 are confirmed fixed in the
    // field.
    const imeAnchorLogsLeft = { start: 20, mid: 20 };
    const imeAnchor = attachImeAnchor(terminal, {
      // #1016: gates the input-line content scan to agents whose chrome the
      // scanner understands. Read per composition, so it tracks the pane's
      // live agent identity without a re-attach.
      getAgentSlug: () => {
        const id = ptyIdRef.current;
        return id ? useStore.getState().surfaceAgent[id]?.slug : undefined;
      },
      onCompositionDiagnostic: ({ phase, baseY, viewportY, cursorY, cursorX, cellHeight, dx, dy, preeditDx, preeditDy, src, held, restAge, outputGap, caretAge, edge, rowSpan, selY, selX }) => {
        const budget = phase === 'start' ? 'start' : 'mid';
        if (imeAnchorLogsLeft[budget] <= 0) return;
        imeAnchorLogsLeft[budget] -= 1;
        // Mirrored into the main-side log file by src/main/index.ts's
        // console-message listener, so the user can share it. The "6" in the
        // tag marks the row-gated preedit-follow build (#1032) so a shared log is
        // unambiguous about which release produced it. src/held/restAge/sel
        // are the cause-3 discriminator: src=resting means the composition
        // started mid-repaint and the anchor used the last resting cell;
        // src=caret with gap= is the #951 discriminator: output was still
        // flowing, so the anchor used the quiet-caret snapshot instead of
        // any buffer cursor; src=marker means the agent's input line was
        // found by content (#1016) and outranked them both. pin= is the
        // textarea correction, preedit= the live composition-view
        // correction.
        console.info(
          `[wmux:ime-anchor6] pty=${ptyIdRef.current} composition-${phase} ybase=${baseY} ydisp=${viewportY} ` +
          `cursor=(${cursorX},${cursorY}) sel=(${selX},${selY}) src=${src}${edge ? ' edge=1' : ''}${rowSpan > 1 ? ` span=${rowSpan}` : ''} held=${held.toFixed(0)}ms ` +
          `restAge=${restAge.toFixed(0)}ms gap=${outputGap.toFixed(0)}ms caretAge=${caretAge.toFixed(0)}ms ` +
          `cellHeight=${cellHeight.toFixed(2)} ` +
          `pin=(${dx.toFixed(1)},${dy.toFixed(1)}) preedit=(${preeditDx.toFixed(1)},${preeditDy.toFixed(1)})` +
          (imeAnchorLogsLeft[budget] === 0 ? ` (last ${budget} record, diagnostic capped)` : ''),
        );
      },
    });

    // Diagnostic-only dead-input watchdog for the intermittent "typing dead
    // until remount (multiview toggle)" field bug. It attempts NO recovery — it
    // logs the discriminating evidence the next time input dies in the wild so
    // the machine/IME-dependent cause can be confirmed from a user log instead
    // of a local repro that has never triggered. keyCodes all 229 => IME claim
    // storm; activeElement tells orphaned-focus (body/other) apart from an
    // IME-layer death (focus still on the xterm textarea). console.warn is
    // mirrored into the main-side log by src/main/index.ts's console-message
    // listener, so it lands in the file the user can share.
    const deadInputWatchdog = createDeadInputWatchdog({
      report: (r) => {
        const active = document.activeElement;
        const activeDesc = active
          ? `${active.tagName.toLowerCase()}.${(active.className || '').toString().slice(0, 40)}`
          : 'null';
        // ptyIdRef.current, not the captured ptyId, so a reconnect that swaps
        // the pty still attributes the log to the live session.
        //
        // #1950: the rest of the line tells the remaining causes apart.
        // mods/stale: the modifier flags the keys carried, and those with no
        // press of that modifier seen since focus-in (a stale Meta silences
        // Space and letters in xterm on Windows).
        // verdict: which branch of our key handler declined the keys (`none`
        // = handed to xterm). prevented: keys already defaultPrevented when
        // they got here — xterm's textarea listener is capture-phase and runs
        // first, so `none` + 0 prevented means xterm encoded no byte at all.
        // xtermComposing: CompositionHelper's own flags, private API.
        console.warn(
          `[wmux:dead-input] pty=${ptyIdRef.current} ${r.keydownCount} keys in ${r.spanMs}ms reached no onData ` +
          `keyCodes=[${r.keyCodes.join(',')}] codes=[${r.codes.join(',')}] activeElement=${activeDesc} ` +
          `keyKinds=[${r.keyKinds.join(',')}] mods=[${r.mods.join(',')}] stale=[${r.staleMods.join(',')}] ` +
          `verdict=[${r.verdicts.join(',')}] prevented=${r.defaultPrevented} ` +
          `xtermComposing=${readXtermCompositionState(terminal)} docFocus=${document.hasFocus() ? 1 : 0}`,
        );
      },
    });
    const modifierPresses = sharedModifierPressTracker();
    // The key handler's verdict on the latest keydown (set by the wrapper
    // around attachCustomKeyEventHandler below), read by the watchdog.
    let keyVerdict: { event: KeyboardEvent; by: string } | null = null;
    const onWatchdogKeyDown = (e: Event): void => {
      const ke = e as KeyboardEvent;
      deadInputWatchdog.onKeyDown({
        keyCode: ke.keyCode,
        isComposing: ke.isComposing,
        code: ke.code,
        key: ke.key,
        mods: formatModifiers(modifiersOf(ke)),
        staleMods: modifierPresses.staleModifiers(ke).join('+'),
        defaultPrevented: ke.defaultPrevented,
        verdict: keyVerdict?.event === ke ? keyVerdict.by : 'unseen',
      });
    };
    terminal.textarea?.addEventListener('keydown', onWatchdogKeyDown);

    // Paint the container backdrop with the xterm theme background so the 4px
    // padding (and the sub-cell rounding gap xterm leaves around its grid) fades
    // into the terminal content instead of exposing the app's --bg-base behind
    // it. Without this, a theme whose UI base differs from its terminal palette
    // (e.g. a dark custom base wrapping the light Hinomaru terminal) frames the
    // terminal in a mismatched border. Falls back to no override when the theme
    // omits a background. Re-applied on theme change in the font/theme effect.
    container.style.backgroundColor = xtermTheme.background ?? '';

    // WebGL addon loading — driven by the shared webglContextPool, NOT called
    // directly. Chromium hard-caps simultaneous WebGL contexts (~16); exceeding
    // it force-evicts the oldest context and blanks that terminal. The pool
    // bounds the live count below the cap and grants contexts to the most
    // recently shown terminals, so persistence can restore an arbitrary session
    // count without any pane going blank. loadWebgl is the pool's "acquire"
    // callback; disposeWebgl is its "evict" callback (reverts to DOM renderer).
    // `replaces`: the addon a rebuild replaces, whose kind (stock or shared
    // context) the new one keeps — see sharedWebglAddonClassFor.
    // Set when building the WebGL renderer failed: the first-resize gate then
    // stops waiting for it.
    let webglBuildFailed = false;
    function loadWebgl(replaces?: WebglAddon) {
      if (webglAddonRef.current) return; // already loaded
      try {
        const SharedContextWebglAddon = sharedWebglAddonClass(replaces);
        const addon: WebglAddon = SharedContextWebglAddon
          ? new SharedContextWebglAddon({ sharedContext: true })
          : new WebglAddon();
        addon.onContextLoss(() => {
          // A real GPU driver reset (not our pool eviction): the context is
          // gone. Dispose, drop to xterm's DOM renderer, and free our pool slot
          // so the pool stops counting us and can re-grant on the next toggle.
          // Route through teardownWebglAddon (not a bare addon.dispose()): a
          // dispose against a genuinely lost context is the most likely one to
          // throw mid-store and skip xterm's own DOM-renderer restore, which
          // is exactly the rendererless flicker-then-black state
          // ensureRendererRestored repairs.
          console.warn('[Terminal] WebGL context lost — falling back to DOM renderer');
          teardownWebglAddon(addon, terminal);
          webglAddonRef.current = null;
          webglContextPool.notifyDisposed(webglTokenRef.current);
          try {
            terminal.refresh(0, terminal.rows - 1);
          } catch {
            // terminal may already be disposed
          }
        });
        terminal.loadAddon(addon);
        webglAddonRef.current = addon;
      } catch {
        console.warn('WebGL addon failed, using DOM renderer');
        webglAddonRef.current = null;
        webglBuildFailed = true;
        // The pool counted this grant: give the slot back, it holds no context.
        webglContextPool.notifyDisposed(webglTokenRef.current);
      }
    }
    loadWebglRef.current = wongttyModule ? null : loadWebgl;
    // Controlled teardown the pool calls when this terminal is evicted to stay
    // under Chromium's context cap. Disposing the addon reverts xterm to its
    // DOM renderer (always available), so the terminal keeps rendering — it
    // just loses GPU acceleration until it is granted a context again.
    function disposeWebgl() {
      if (!webglAddonRef.current) return;
      teardownWebglAddon(webglAddonRef.current, terminal);
      webglAddonRef.current = null;
      try {
        terminal.refresh(0, terminal.rows - 1);
      } catch {
        // terminal may already be disposed
      }
    }
    disposeWebglRef.current = wongttyModule ? null : disposeWebgl;

    // Issue #166 — defensive full-range repaint for the "garbled glyphs until
    // resize" corruption (dirty-region desync). Strategy and trigger rationale
    // live in terminal/glyphRepaint.ts. Every reason (focus / visible / burst /
    // settle-verify)
    // does a plain full-range refresh; "focus" is throttled because it fires on
    // every keyboard pane-nav / MCP pane.focus via useActivePaneFocus's
    // term.focus(), not just mouse clicks, so the throttle is load-bearing. The
    // repaint must NOT clearTextureAtlas (see the repaint body): xterm shares one
    // glyph atlas across same-config panes, so clearing it corrupts the others.
    const glyphRepaint = createGlyphRepaintScheduler({
      repaint: (reason) => {
        if (terminalRef.current !== terminal) return;
        // A hidden pane (background workspace/tab, display:none) skips the
        // burst refresh — nobody can see the staleness, and the `visible`
        // repaint on re-show repairs it at the moment it matters. Without
        // this gate, N background agent panes each schedule a full-range
        // refresh after every output burst. The idle-tail settle-verify is
        // gated for the same reason: a hidden pane is repaired by `visible`
        // on reveal, so its verify would be wasted GPU work.
        if ((reason === 'burst' || reason === 'settle-verify') && !isVisibleRef.current) return;
        // Do NOT clearTextureAtlas here (#191). xterm shares ONE glyph atlas
        // across every same-config terminal (CharAtlasCache); clearing it from
        // one pane empties it for all of them, and siblings that do not rebuild
        // their model on a focus event then sample an emptied/repositioned atlas
        // and render garbled or blank glyphs. A full-range refresh repairs only
        // this pane's dirty-region staleness without mutating the shared atlas.
        try {
          // Diagnostic (#318): lets a future reporter log distinguish "flush
          // fired but didn't repair" from "flush never fired". console.debug
          // maps to the Verbose level (hidden by default, dropped when DevTools
          // is closed). Remove once #318 is confirmed fixed in the reporter's
          // environment.
          console.debug('[wmux:glyph-repaint]', reason);
          terminal.refresh(0, terminal.rows - 1);
        } catch {
          // terminal may already be disposed
        }
      },
    });
    glyphRepaintRef.current = glyphRepaint;
    const onTextareaFocus = () => glyphRepaint.onFocus();
    // terminal.textarea exists once open() has run (above).
    terminal.textarea?.addEventListener('focus', onTextareaFocus);

    // Shared-atlas page-merge guard (2026-08-01 report) — see atlasGuard.ts
    // for the root cause. glyphRepaint's refresh() above never touches the
    // shared texture atlas (by design, #191); the guard watches the atlas's
    // page pool across ALL panes and performs a coherent clear+refresh-all
    // before (or, worst case, right after) the addon's page-merge path runs —
    // the merge is what corrupts glyph references pane-wide.
    const unregisterAtlasGuard = atlasGuard.register({
      getAddon: () => (terminalRef.current === terminal ? webglAddonRef.current : null),
      refresh: () => {
        try {
          terminal.refresh(0, terminal.rows - 1);
        } catch {
          // terminal may already be disposed
        }
      },
    });

    // Only fit immediately if the container is actually visible (non-zero size).
    // If the workspace starts hidden (display:none), skip the initial fit so we
    // don't corrupt the terminal with 0 cols/rows. The visibility-watcher effect
    // below will trigger a proper fit when the workspace is shown.
    // #1002: an adoption whose container has no size yet (a restructure on a
    // hidden workspace — an agent splitting a background pane, say) has no
    // valid fit to restore against. Hold the parked viewport until one runs.
    // An engine swap to xterm.js takes its WebGL renderer before its first fit.
    // Fitted with the DOM renderer's cell first, the grid comes out a few
    // columns off and is corrected once WebGL is in: two resizes, two SIGWINCH
    // for the program in the pane (R10). A hidden one takes it on its reveal.
    swapWebglOnRevealRef.current = false;
    if (carry && !wongttyModule && !adopted) {
      if (isVisibleRef.current && container.offsetWidth > 0 && container.offsetHeight > 0 && !webglContextPool.acquireWouldEvict(webglTokenRef.current)) {
        webglContextPool.acquire(webglTokenRef.current, loadWebgl, disposeWebgl);
      } else {
        swapWebglOnRevealRef.current = true;
      }
    }

    // A fresh mount's first PTY resize waits for the grid it will keep: the
    // bundled webfont loaded and WebGL in (firstResizeGate.ts). An adoption,
    // an engine swap and a fixed grid keep a live grid and send at once.
    // A WebGL renderer is still to come for this pane: the reveal effect builds
    // it on webglUpgradeQueue. The first-resize gate (a fresh mount) and an
    // adoption's first fit both wait for it rather than fit the DOM cell.
    const webglUpgradePending = () => isVisibleRef.current && !!loadWebglRef.current && !webglAddonRef.current
      && !webglBuildFailed && !webglContextPool.acquireWouldEvictShown(webglTokenRef.current);
    resizeGateRef.current?.dispose();
    const firstResizeGate = adopted || carry || wongttyModule || fixedGeometryRef.current
      ? null
      : createFirstResizeGate({
        shown: () => isVisibleRef.current,
        fontReady: () => primaryFontLoaded(document.fonts, terminal.options.fontFamily, terminal.options.fontSize),
        rendererPending: webglUpgradePending,
        proposal: () => {
          const dims = proposedSafeDimensions(fitAddon, container);
          return dims ? `${dims.cols}x${dims.rows}` : null;
        },
        requestFrame: (cb) => requestAnimationFrame(cb),
        cancelFrame: (handle) => cancelAnimationFrame(handle),
        setTimer: (cb, ms) => setTimeout(cb, ms),
        clearTimer: (handle) => clearTimeout(handle),
      }, FIRST_RESIZE_GATE_BOUND_MS, WEBGL_UPGRADE_HIDE_MAX_MS);
    resizeGateRef.current = firstResizeGate;
    heldResizeRef.current = null;

    let pendingAdoptViewport: ParkedTerminal | null = null;
    // #1255: sub-floor proposals (mid-split/restoring container) are treated
    // exactly like a hidden container — no fit, and an adoption holds its
    // parked viewport until a real fit runs.
    // An adoption does not fit here: its container is not laid out yet
    // (adoptFitPendingRef). Its first fit is the ResizeObserver's, after the
    // layout, and that fit restores the parked viewport (pendingAdoptViewport):
    // the fit can change how many rows the viewport holds, which moves what
    // "the bottom" means, so a pane parked at the bottom lands at the bottom.
    const initialFitRan = !adopted && container.offsetWidth > 0 && container.offsetHeight > 0 && !!proposedSafeDimensions(fitAddon, container);
    if (initialFitRan) {
      fitAddon.fit();
    } else if (adopted) {
      pendingAdoptViewport = adopted;
    }

    // Wait for fonts to fully load, then rebuild the WebGL glyph atlas.
    // font-display:swap causes the browser to render with a fallback font first,
    // so the WebGL atlas may contain glyphs measured with wrong metrics.
    // A simple refresh() doesn't rebuild the atlas — we must dispose and
    // recreate the WebGL addon to force a full atlas rebuild.
    //
    // #1497: the cell itself was measured with the fallback font too, and xterm
    // never re-measures a size it considers valid — so re-measure here, before
    // the hidden-container bail (the measurement is layout-independent, and a
    // hidden pane would otherwise reveal with the stale cell). A changed cell
    // fires onCharSizeChange, whose subscription below refits.
    document.fonts.ready.then(() => {
      if (!terminalRef.current || terminalRef.current !== terminal) return;
      forceCharSizeMeasure(terminal);
      if (container.offsetWidth === 0 || container.offsetHeight === 0) {
        // Hidden (a background workspace, or under a rail page): the reveal
        // redraws the glyphs once xterm knows the pane is on screen.
        if (webglAddonRef.current) atlasStaleRef.current = fontAtlasClears;
        return;
      }
      if (webglAddonRef.current) {
        // [#191/#197] Release the old context (not just dispose) before
        // recreating — this runs once per terminal on mount, so on a multi-pane
        // restore it is a burst of dispose+create pairs; leaking the old
        // contexts here is a prime zombie-context source.
        const replaced = webglAddonRef.current;
        teardownWebglAddon(replaced, terminal);
        webglAddonRef.current = null;
        loadWebgl(replaced);
      }
      // runFit carries the selection guard, the #1255 floor gate and — unlike
      // a direct addon fit — the sendResize, which a re-measured cell needs:
      // cols/rows change here, and the PTY must hear about it.
      runFit();
      terminal.refresh(0, terminal.rows - 1);
    });
    // fonts.ready can settle before the webfont is even requested; a load that
    // finishes later is caught here. measure() is a no-op for an unchanged cell.
    const onFontsLoadingDone = () => {
      if (terminalRef.current === terminal) forceCharSizeMeasure(terminal);
    };
    document.fonts.addEventListener('loadingdone', onFontsLoadingDone);

    // pendingFitRef lives at hook scope so every guarded site can reach it, so a
    // debt left by the PREVIOUS terminal (ptyId change re-runs this effect) would
    // otherwise make the new one fit on its first selection change.
    pendingFitRef.current = false;

    // Track last sent dimensions to avoid redundant resizes
    let lastSentCols = 0;
    let lastSentRows = 0;
    resetSentRef.current = () => { lastSentCols = 0; lastSentRows = 0; };

    // The container-resize fit, extracted so the selection-release retry below
    // runs the SAME path — including scroll preservation and sendResize —
    // rather than a thinner copy that drifts (#747).
    //
    // IMPORTANT: skip when the container has zero dimensions (display:none
    // workspace). Fitting a hidden terminal produces 0 cols/rows, which
    // corrupts the PTY buffer and manifests as "infinite content duplication"
    // when switching back to it.
    // One outstanding retry at a time. Without a handle we could neither cancel
    // a queued fit at teardown nor stop several selection events in the same
    // debt window from each scheduling their own.
    let pendingFitRaf: number | null = null;
    // #1436: a shrink hands the PTY its new geometry BEFORE xterm shrinks, so
    // the handle for that deferred local fit lives here — teardown and a newer
    // resize both have to be able to drop it.
    let cancelOrderedFit: CancelOrderedFit | null = null;
    // `adoptFirst`: an adoption's first fit (the ResizeObserver below). It is
    // the one fit the hold lets through, and it does not wait for a selection
    // to be released: the adopted grid is the pre-restructure one, clipped by
    // its new box, and the mount fit it replaces never waited either. True when
    // a fit ran (or was handed to the ordered path), false when it was skipped.
    const runFit = (adoptFirst = false): boolean => {
      try {
        const term = terminalRef.current;
        if (!term) return false;
        // Identity guard, as at every other async site in this hook (fonts.ready,
        // hydrateForRead, …). A ptyId change re-runs this effect; a frame queued
        // by the previous one would otherwise fit against the OLD container and
        // fitAddon and then send those dimensions to ptyIdRef.current — which by
        // then points at the NEW pty.
        if (term !== terminal) return false;

        // An adoption's first fit runs once its layout and renderer are in.
        if (!adoptFirst && holdForAdopt()) return false;
        // Nor while a reveal's WebGL build is queued: a fit now measures the
        // DOM cell, and leaves xterm at a grid the PTY is not given. The
        // release fits whatever the box is by then.
        if (revealHoldRef.current) return false;
        // Nor while a reveal's held output is still parsing: it was written
        // for the old width. The catch-up's end fits.
        if (revealCatchupRef.current) return false;

        if (container.offsetWidth === 0 || container.offsetHeight === 0) return false;

        // #1255: floor gate BEFORE the selection guard — a sub-floor proposal
        // records no fit debt: layout settling re-fires the ResizeObserver,
        // which is the retry. (Checked before claimFit so the debt mechanism
        // stays reserved for selection-deferred fits.)
        const proposed = proposedSafeDimensions(fitAddon, container);
        if (!proposed) return false;

        // Selection-preservation guard: xterm's SelectionService clears the
        // active selection on any rowsChanged event from fit(). While the user
        // is dragging out a selection (or while one is live waiting to be
        // copied) skip this fit and record the debt — releasing the selection
        // fires no ResizeObserver tick, so without this the fit is simply lost.
        if (!adoptFirst && !claimFit(term, pendingFitRef)) {
          console.debug('[Terminal] resize fit deferred — active selection');
          return false;
        }
        pendingFitRef.current = false;

        // Everything that must happen locally, in one place, so the shrink path
        // can run the SAME body one IPC round trip later instead of a thinner
        // copy that drifts (the lesson of #747).
        const applyLocalFit = () => {
          const live = terminalRef.current;
          // Re-check on the deferred path: the wait is short, but a ptyId change
          // or an unmount inside it must not fit the NEW terminal against the
          // OLD container/addon.
          if (!live || live !== terminal) return;
          if (container.offsetWidth === 0 || container.offsetHeight === 0) return;

          const prevYBase = live.buffer.active.baseY;
          const prevYDisp = live.buffer.active.viewportY;
          const wasScrolledUp = prevYDisp < prevYBase;
          const distFromBottom = prevYBase - prevYDisp;

          fitAddon.fit();

          if (wasScrolledUp) {
            const newYBase = live.buffer.active.baseY;
            const targetYDisp = Math.max(0, newYBase - distFromBottom);
            live.scrollToLine(targetYDisp);
          }

          // #1002: first real fit after adopting into a hidden container. The
          // park's own reading wins over the one taken above, which was measured
          // against a viewport that had no size to be scrolled in.
          if (pendingAdoptViewport) {
            restoreParkedViewport(pendingAdoptViewport);
            pendingAdoptViewport = null;
          }

          const { cols, rows } = live;
          const id = ptyIdRef.current;
          // The shrink path already sent `proposed` and recorded it, so this
          // stays quiet unless fit() actually landed somewhere else — in which
          // case the correction is exactly what we want to send.
          if (id && cols > 0 && rows > 0 && (cols !== lastSentCols || rows !== lastSentRows)) {
            lastSentCols = cols;
            lastSentRows = rows;
            sendResize(id, cols, rows);
          }
        };

        const currentPtyId = ptyIdRef.current;
        const order = currentPtyId
          ? resizeOrderFor(term.rows, proposed.rows)
          : 'local-first';

        // A newer resize supersedes a deferred one: drop the old handle rather
        // than let two fits race to apply different geometries.
        cancelOrderedFit?.();
        cancelOrderedFit = runOrderedFit({
          order,
          sendGeometry: () => {
            // Only reached on the shrink path, where currentPtyId is non-null.
            lastSentCols = proposed.cols;
            lastSentRows = proposed.rows;
            return sendResize(currentPtyId as string, proposed.cols, proposed.rows);
          },
          applyLocalFit: () => {
            cancelOrderedFit = null;
            try {
              applyLocalFit();
            } catch {
              // ignore fit errors during unmount, as on the synchronous path
            }
          },
        });
        return true;
      } catch {
        // ignore fit errors during unmount
        return false;
      }
    };
    runFitRef.current = () => runFit();

    // Auto-copy on selection (debounced) — selection survives just long enough
    // for the user to release the mouse, then we push it to the clipboard.
    // Without this, the only path is the explicit Ctrl+C / right-click flow,
    // which loses selections that get wiped by PTY data, focus changes, or
    // any fit() that slipped past the guards. The debounce + empty-filter
    // logic lives in `createAutoSelectionCopy` so it can be unit-tested
    // without xterm. We deliberately do NOT show the success toast here —
    // auto-copy wasn't keybind-triggered, so a flashing "Copied!" would be
    // UI noise. Errors are also silent: the explicit Ctrl+C path still
    // surfaces them on retry.
    const autoCopy = createAutoSelectionCopy({
      // Silent on the web too: a refused auto-copy is not kept for the next
      // key, which could be the ⌘V meant to paste what the clipboard holds.
      write: (text) => window.clipboardAPI.writeText(toPlatformClipboardText(text, window.electronAPI?.platform), { keepIfRefused: false }),
      resolve: (text) => resolveCopyText(ptyId, text),
    });
    const selectionDisposable = terminal.onSelectionChange(() => {
      autoCopy.onSelection(terminal.getSelection());
      // A pane being selected in redraws every frame: hand over what it held.
      if (terminal.hasSelection()) releaseCappedTerminalOutput(terminal);
      // Settle a deferred fit (#747). This is the event the guards' "next
      // ResizeObserver tick" assumed but never got: a selection release is not
      // a size change. rAF so xterm has finished updating its selection state
      // before fit() reflows the buffer, matching the observer's own timing.
      if (pendingFitRef.current && !terminal.hasSelection()) {
        if (pendingFitRaf !== null) cancelAnimationFrame(pendingFitRaf);
        pendingFitRaf = requestAnimationFrame(() => {
          pendingFitRaf = null;
          runFit();
        });
      }
    });

    // #1497: refit whenever xterm's cell changes. xterm also re-measures inside
    // its own resize (_afterResize), i.e. AFTER FitAddon computed cols/rows from
    // the old cell; without this the screen overflows its container until the
    // next resize. Deferred to a frame because the event fires mid-resize. No
    // loop: the refit re-measures the same cell, and measure() fires only on a
    // change.
    const charSizeDisposable = onCharSizeChange(terminal, () => {
      if (pendingFitRaf !== null) cancelAnimationFrame(pendingFitRaf);
      pendingFitRaf = requestAnimationFrame(() => {
        pendingFitRaf = null;
        runFit();
      });
    });

    // Keyboard-protocol negotiation folded from this pane's own output
    // (kitty / win32-input-mode / modifyOtherKeys). Shift+Enter / Escape
    // encoding reads it; unknown = local LF for Shift+Enter, bare ESC for
    // Escape. An adopted terminal keeps the state its previous mount parked
    // (#1228 review: otherwise a workspace switch makes a live Codex fall
    // back to LF / bare ESC instead of win32-input-mode) —
    // unless the pane's foreground command died while it was parked: the
    // alive→dead edge can fire inside the park→adopt window where no
    // subscription observes it, so the seed refuses the same liveness the
    // reset below keys on.
    const seedState = useStore.getState();
    const parkedKnownGone = seedState.agentAliveByPtyId[ptyId] === false
      || seedState.commandRunningByPtyId[ptyId] === false;
    // The same park→adopt window can hide the agent's death edge from the
    // prompt-mode guard (subscription below): re-ask on adopt when process
    // truth already reads it dead. A no-op unless the guard declined a reset.
    if (adopted && seedState.agentAliveByPtyId[ptyId] === false) {
      shellPromptModeResetFor(terminal)?.processGone();
    }
    const keyboardRef = { current: adopted && !parkedKnownGone
      ? parkedKeyboardByTerminal.get(terminal) ?? INITIAL_REMOTE_KEYBOARD_STATE
      // An engine swap keeps what the old terminal folded (R7).
      : carry && !parkedKnownGone ? carry.keyboard
      : INITIAL_REMOTE_KEYBOARD_STATE };
    // On Windows `?9001h` says nothing about the app: ConPTY emits it at the
    // start of every session on its own behalf, so trusting it armed win32 key
    // records for every pane on the box (#1363). kitty / modifyOtherKeys still
    // fold normally — an app has to ask for those itself.
    // The PANE's host decides this, not the machine drawing it: the browser
    // build reports the daemon's OS through `hostPlatform` (null until known);
    // the desktop has no such member and is its own host.
    const hostPlatform = () =>
      (window.electronAPI as { hostPlatform?: () => string | null }).hostPlatform?.() ?? window.electronAPI.platform;
    const foldOpts = () => ({ trustWin32Input: hostPlatform() !== 'win32' });
    // #1694: the Codex newline mapping lives only while the command runs. The
    // detected slug can outlive Codex, so the pane's own OSC 133;A ends the
    // mapping at once and 133;C starts it again. The liveness edges above need
    // no hook here: the same hydrate that flips them clears the slug.
    const atPromptRef = { current: false };
    // ...and a command started before that stale slug is dropped must not
    // re-arm it: the prompt edge that ended Codex latches the mapping off until
    // the slug goes (subscription below) or the grace window passes.
    const codexEndedAtRef: { current: number | null } = { current: null };
    // The unscanned end of the last chunk, so a marker split across two data
    // events is still seen.
    const promptTailRef = { current: '' };
    if (hostPlatform() === 'win32') learnPtyShells(ptyId);
    const noteKeyboard = (data: string | Uint8Array) => {
      keyboardRef.current = foldRemoteKeyboardState(keyboardRef.current, data, foldOpts());
      parkedKeyboardByTerminal.set(terminal, keyboardRef.current);
      if (hostPlatform() === 'win32') {
        const wasAtPrompt = atPromptRef.current;
        const folded = foldAtPromptCarry(wasAtPrompt, promptTailRef.current, data);
        atPromptRef.current = folded.atPrompt;
        promptTailRef.current = folded.tail;
        codexEndedAtRef.current = noteCodexEndedByPrompt(
          codexEndedAtRef.current,
          wasAtPrompt,
          atPromptRef.current,
          useStore.getState().surfaceAgent[ptyId]?.slug,
          Date.now(),
        );
      }
    };
    // Whether xterm encodes keys for this pane right now: the extension is on
    // for this terminal (an adopted one keeps its own) and the pane's app has
    // pushed kitty flags. Read per key from xterm itself (see xtermKittyFlags);
    // the fold above (noteKeyboard) is the fallback if that ever moves.
    const kittyEncoderOn = terminal.options.vtExtensions?.kittyKeyboard === true;
    const kittyNegotiated = () => {
      if (!kittyEncoderOn) return false;
      const flags = xtermKittyFlags(terminal);
      return flags === undefined ? keyboardRef.current.kitty : flags > 0;
    };
    if (kittyEncoderOn) installKittyPromptReset(terminal);
    // A Ctrl+letter wmux resolves itself goes out in the form the pane asked
    // for: kitty `CSI <letter>;5u` once it pushed flags, the C0 byte otherwise.
    const ctrlLetterForPane = (byte: string) => (kittyNegotiated() ? kittyCtrlLetter(byte) : byte);
    // Releases of keys whose press never reached xterm (see UnpairedReleaseFilter).
    const unpairedReleases = new UnpairedReleaseFilter();
    const clearUnpairedReleases = () => unpairedReleases.clear();
    terminal.textarea?.addEventListener('blur', clearUnpairedReleases);

    // #1228 review (C1): the fold is liveness-scoped. When process-truth or
    // OSC 133 says the pane's foreground command is gone, any negotiation it
    // armed (?9001h / kitty push) is stale — the next app in the pane starts
    // from a clean slate, not the dead app's encoding. Same edges #1210 uses.
    const unsubscribeKeyboardLiveness = useStore.subscribe((state, prev) => {
      // #1694: the stale Codex slug is gone, so the end-of-Codex latch has
      // done its job; a fresh detection arms the mapping straight away.
      codexEndedAtRef.current = clearCodexEndedOnSlug(codexEndedAtRef.current, state.surfaceAgent[ptyId]?.slug);
      const gone = (now: boolean | undefined, was: boolean | undefined) =>
        now === false && was !== false;
      if (
        gone(state.commandRunningByPtyId[ptyId], prev.commandRunningByPtyId[ptyId])
        || gone(state.agentAliveByPtyId[ptyId], prev.agentAliveByPtyId[ptyId])
      ) {
        keyboardRef.current = INITIAL_REMOTE_KEYBOARD_STATE;
        parkedKeyboardByTerminal.delete(terminal);
        // xterm keeps the kitty flags a dead app pushed and never popped;
        // drop them with it so the next app gets legacy keys again.
        if (kittyEncoderOn) resetXtermKitty(terminal);
      }
      // The #1794 prompt-mode guard may have declined a mouse / focus reset
      // because process truth read the agent alive at the prompt: on Windows
      // when the CIM tree snapshot failed (low memory) and the agent tracker
      // had not caught up yet, and on every WSL pane. Its death edge re-asks
      // the probe. Only the agentAlive edge: it is the tracker's confirmed
      // death of the watched pid (ProcessMonitor never reads "unknown" as
      // dead), so it cannot fire while that process lives. The
      // commandRunning edge is not used: the guard already reads OSC 133
      // in-stream, and the store copy is a 15 s poll that can predate a TUI
      // started since. A misattributed pick (a wrapper that exited while its
      // TUI runs on) gains nothing from the edge: a foreground TUI holds the
      // pane in the command phase, so the guard only keeps the hint for the
      // next prompt, and the reset still needs the probe's `true`. On native
      // Windows that is the tree walk, which still sees the TUI. Where the
      // tracker is the only truth (POSIX, WSL, a failed CIM snapshot) it is
      // the same single reading a prompt arriving after the edge already
      // acts on, so the edge admits nothing the first ask would not.
      if (gone(state.agentAliveByPtyId[ptyId], prev.agentAliveByPtyId[ptyId])) {
        shellPromptModeResetFor(terminal)?.processGone();
      }
    });

    // Side effects every real user keystroke owes the pane, whichever path
    // writes the byte. terminal.onData runs these for xterm-encoded keys; the
    // direct-write branches in the custom key handler run them for bytes we
    // encode ourselves. Before this, direct writes fed only the dead-input
    // watchdog, so a directly-written Ctrl+C (0x03) skipped the interrupt
    // observer and the running dot waited on main's round-trip — the exact
    // latency the renderer half exists to avoid (Claude 2.1.236 fires no Stop
    // hook on Ctrl+C).
    const noteUserKeystroke = (data: string) => {
      useStore.getState().clearResumeHint(ptyId);
      deadInputWatchdog.onData();
      noteTerminalInput(terminal);
      noteTypedInto(ptyId);
      if (interruptKeystrokes.observe(ptyId, data)) {
        useStore.getState().clearSurfaceTurnOpen(ptyId);
      }
    };

    // Clipboard + shortcut handling. The wrapper records, for the
    // dead-input watchdog only, whether each keydown was handed to xterm and,
    // if not, roughly why (#1950). It never changes the handler's answer.
    // Ahead of it, on a kitty-negotiated pane, a keyup whose keydown never
    // reached xterm's encoder is kept from xterm, so the app gets no release
    // without a press.
    terminal.attachCustomKeyEventHandler((e) => {
      if (e.type === 'keyup' && unpairedReleases.swallowsKeyup(e, kittyNegotiated())) return false;
      const pass = handleTerminalKey(e);
      if (e.type === 'keydown') {
        keyVerdict = {
          event: e,
          by: pass ? 'none' : describeDeclinedKey(e, {
            isPressDuplicate: (ev) => shortcutPressGuard.isDuplicate(ev),
            bindings: activeShortcutBindings(),
            prefixKeyCode: useStore.getState().prefixConfig.key,
          }),
        };
        unpairedReleases.noteKeydown(e, pass);
        // A key the user pressed here, not a byte xterm sent on its own (a
        // cursor-position reply also arrives as onData): clears a reconnected
        // pane's lost-input notice.
        if (e.key !== 'Shift' && e.key !== 'Control' && e.key !== 'Alt' && e.key !== 'Meta') notePaneUserInput(ptyId);
      }
      return pass;
    });
    // Runs only from xterm's key events, after this effect has finished.
    const handleTerminalKey = (e: KeyboardEvent): boolean => {
      // xtermjs/xterm.js#6112: under kitty, a key the IME consumes must not
      // reach xterm's encoder (see imeKeyLeaksUnderKitty).
      if (imeKeyLeaksUnderKitty(e, kittyNegotiated())) return false;
      if (e.type !== 'keydown') return true;

      // The IME's plain-key follow-up of a press already acted on (a
      // shortcut run, or a released shortcut's byte written below): never
      // PTY input. useKeyboard swallows it first; this keeps the pane from
      // encoding it should that ever not happen. See ShortcutPressGuard.
      if (shortcutPressGuard.isDuplicate(e)) {
        e.preventDefault();
        return false;
      }

      // Deterministic newline keys (Shift+Enter, Ctrl+J). Resolved by physical
      // `code` where needed so a CJK IME can't mangle the keystroke: xterm
      // derives Ctrl+<letter> from the deprecated `keyCode`, which becomes 229
      // ("Process") under an active IME, silently dropping Ctrl+J. We emit the
      // byte ourselves and bypass xterm. The resolver defers during an active
      // IME composition and when the user has bound Ctrl+J themselves. See
      // terminal/newlineKeys.ts.
      const newlineByte = resolveNewlineKeyByte(e, {
        hasCustomCtrlJBinding: useStore.getState().customKeybindings.some(
          (kb) => kb.key === 'Ctrl+J',
        ),
        protocol: keyboardRef.current,
        // Local pane: un-negotiated Shift+Enter is LF (Ctrl+J), not CSI-u.
        // Claude Code inside wmux never pushes kitty, so the historical CSI-u
        // default was Escape + garbage and the prompt submitted (#1152).
        shiftEnterFallback: 'lf',
        // #1694: native Windows Codex takes Alt+Enter as its newline. Keyed
        // on the detected agent, not on `?9001h` — ConPTY emits that for
        // every pane, so the fold ignores it on a Windows host (#1363).
        altEnterNewline: wantsAltEnterNewline({
          hostPlatform: hostPlatform(),
          isWsl: wslByPtyId.get(ptyId),
          agentSlug: useStore.getState().surfaceAgent[ptyId]?.slug,
          atPrompt: atPromptRef.current,
          codexEndedAt: codexEndedAtRef.current,
        }),
      });
      // A pane that pushed kitty flags gets Shift+Enter from xterm's encoder.
      // Ctrl+Enter / Ctrl+J keep wmux's LF: that is a newline wmux promises,
      // not a key the app asked to receive encoded.
      const shiftEnterToXterm = newlineByte !== null && e.shiftKey && !e.ctrlKey
        && (e.key === 'Enter' || e.code === 'Enter' || e.code === 'NumpadEnter')
        && xtermEncodesKey(e, kittyNegotiated());
      if (newlineByte !== null && !shiftEnterToXterm) {
        e.preventDefault();
        // #1361: ordered behind an IME commit that xterm has queued but not
        // yet sent. With no IME in play this runs synchronously, exactly as
        // before.
        compositionCommitGate.runAfterCommit(() => {
          window.electronAPI.pty.write(ptyId, newlineByte);
          noteUserKeystroke(newlineByte);
        });
        return false;
      }

      // Escape. Written here — not left to xterm — for two reasons:
      //   1. IME / TSF: xterm's CompositionHelper drops every keyCode-229
      //      keydown, so a CJK IME (or a desynced TSF context while a TUI
      //      streams) swallows Escape. Tab still works because it is keyCode 9.
      //   2. Protocol: a pane that asked for kitty / win32-input-mode will
      //      wait for CSI-u / a KEY_EVENT_RECORD if we send a bare ESC, and
      //      Escape then does nothing for the rest of the turn (#1152).
      // `!isComposing` (inside isBareEscape) defers to the IME while a
      // candidate window is open, where Escape cancels the preedit.
      if (isBareEscape(e) && !xtermEncodesKey(e, kittyNegotiated())) {
        const escapeByte = encodeEscape(keyboardRef.current);
        e.preventDefault();
        window.electronAPI.pty.write(ptyId, escapeByte);
        noteUserKeystroke(escapeByte);
        return false;
      }

      // ─── Shortcuts leave xterm; everything else is terminal input ────
      // useKeyboard (window capture phase) has already run the shortcut; xterm
      // must not ALSO encode it — its keydown handler ignores preventDefault,
      // so without `return false` here Ctrl+D would both split the pane and
      // send EOT (0x04), echoed by PowerShell as `^D`.
      //
      // #1455 — which keys are shortcuts is not listed here. It is answered by
      // the SAME resolver useKeyboard dispatches with, over the SAME effective
      // bindings (shared/keymap.ts + the user's overrides). The hand-kept
      // bubble lists this replaced disagreed with useKeyboard in both
      // directions: they swallowed bare Ctrl+Up/Down that nothing handled,
      // missed a moved prefix key, and needed a second copy of the modifier
      // rules to honour a disabled built-in (#1152). On macOS the ⌘ family is
      // simply not Ctrl, so Ctrl+D (EOF), Ctrl+K (kill-line) and friends reach
      // readline there (owner-reported 2026-07-19).
      const bindings = activeShortcutBindings();
      const shortcut = resolveShortcut(e, bindings);
      // A built-in the user switched off or moved away (Settings → Shortcuts)
      // is the pane's again: xterm PROCESSES it — Ctrl+T reaches Codex's
      // transcript, Alt+Up reaches a TUI — instead of the combo bubbling to a
      // useKeyboard that no longer claims it and dying in both worlds.
      if (shortcut === null && resolveShortcut(e, defaultShortcutBindings()) !== null) {
        // #1227 — xterm encodes Ctrl+letter from keyCode (QWERTY position).
        // Write the logical control byte ourselves so a disabled Ctrl+T on
        // Dvorak still delivers 0x14 instead of whatever physical keyCode says.
        // A pane that pushed kitty flags gets it from xterm's encoder instead.
        if (xtermEncodesKey(e, kittyNegotiated())) return true;
        const releasedCtrl = resolveCtrlLetterByte(e);
        if (releasedCtrl) {
          e.preventDefault();
          shortcutPressGuard.noteActed(e);
          window.electronAPI.pty.write(ptyId, ctrlLetterForPane(releasedCtrl));
          noteUserKeystroke(releasedCtrl);
          return false;
        }
        return true;
      }
      // No paired computer, or a custom keybinding on the chord: the PC rail
      // does not take it, so the pane gets Shift+Alt+Arrow / Home.
      if (isPcRailAction(shortcut) && !pcRailClaimsKey(useStore.getState(), e)) return true;
      // On the alternate screen Ctrl+M is the full-screen app's Enter, not a
      // scrollback bookmark (useKeyboard asks the same predicate).
      if (shortcut === 'addBookmark' && !claimsBookmarkKey(terminal)) return true;
      // #1280 — the Rich Input chord bubbles from HERE, instead of merely
      // being preventDefault'd downstream: xterm's own encode path calls
      // stopPropagation (its `cancel()`), so otherwise the chord never reaches
      // useComposeShortcut's document listener — or it reaches it after the
      // ctrl encoder below wrote BEL (0x07): `^G` in the shell plus the
      // popover, the reported bug. Same predicate as the popover gate, so the
      // two cannot disagree about which keydown is the chord.
      //
      // Ownership is the other half: the popover acts on the active leaf's
      // pty, so a floating pane / brain embed would see the key swallowed
      // here and declined there. Those surfaces keep encoding 0x07.
      if (shortcut === 'richInput') {
        if (composeOwnerHost(e.target).owns && isComposeChord(e, bindings)
            && !useStore.getState().inspectModeActive) {
          return false; // let DOM bubble to useComposeShortcut
        }
      } else if (shortcut === 'toggleBotsTerminal' && botsTerminalToggle() === null) {
        // No shortcut without a terminal to show on the Bots page: it goes on
        // below as any other Ctrl+Shift combo, never as ^T to the pane.
      } else if (shortcut === 'mentionAgent') {
        // Same gate as useKeyboard: claimed only in the active agent pane's own
        // terminal. In a shell — or a floating pane / brain embed while a leaf
        // agent is active — the key is this terminal's (F2 → mc / htop / vim),
        // unless it is a ⌘ chord on macOS, which bubbles for the toast.
        if (mentionKeyClaim(useStore.getState(), e, window.electronAPI?.platform) !== null) return false;
      } else if (shortcut !== null) {
        return false; // let DOM bubble to useKeyboard
      }
      // The prefix trigger (Ctrl+B by default, whatever key the user set).
      if (isPrefixTrigger(e, useStore.getState().prefixConfig.key)) {
        return false;
      }
      // Ctrl+Shift+C / Ctrl+Shift+V are explicit copy/paste, handled below.
      // Let them fall through; bubble every OTHER Ctrl+Shift combo to app
      // shortcuts. Exception matched by physical `code` so it survives a CJK IME
      // (e.key would be a composed jamo / 'Process', not 'C'/'V') — without this
      // the copy/paste handlers below were dead under any IME and even plain.
      if (e.ctrlKey && e.shiftKey && e.code !== 'KeyC' && e.code !== 'KeyV') {
        return false; // all other Ctrl+Shift combos → app shortcuts
      }

      // Custom keybindings: let function keys and matched combos pass through to useKeyboard
      const { customKeybindings } = useStore.getState();
      if (customKeybindings.length > 0) {
        const parts: string[] = [];
        if (e.ctrlKey) parts.push('Ctrl');
        if (e.shiftKey) parts.push('Shift');
        if (e.altKey) parts.push('Alt');
        let k = e.key;
        if (k.length === 1) k = k.toUpperCase();
        parts.push(k);
        const combo = parts.join('+');
        if (customKeybindings.some((kb) => kb.key === combo)) {
          return false; // let useKeyboard handle it
        }
      }

      // #1950: a printable key carrying a Meta flag this window never saw
      // pressed (Windows keeps a released Win key in its key state). xterm
      // encodes nothing for it, so Space and letters died in every pane until
      // a restart. Type the plain character instead, below the shortcut checks
      // so every binding still wins. See terminal/staleMetaKey.ts.
      const staleMods = e.metaKey ? modifierPresses.staleModifiers(e) : [];
      const staleMetaText = resolveStaleMetaText(e, {
        platform: window.electronAPI?.platform,
        staleMods,
        xtermEncodes: xtermEncodesKey(e, kittyNegotiated()),
      });
      if (staleMetaText !== null) {
        e.preventDefault();
        if (staleMetaNotice.shouldLog(modifierPresses.focusSession())) {
          console.warn(
            `[wmux:stale-meta] pty=${ptyIdRef.current} typed through a stale Meta flag ` +
            `keyCode=${e.keyCode} code=${e.code} mods=[${formatModifiers(modifiersOf(e))}] ` +
            `stale=[${staleMods.join(',')}] docFocus=${document.hasFocus() ? 1 : 0}`,
          );
        }
        compositionCommitGate.runAfterCommit(() => {
          window.electronAPI.pty.write(ptyId, staleMetaText);
          noteUserKeystroke(staleMetaText);
        });
        return false;
      }

      // ⌘Backspace deletes to the start of the line (xterm encodes no ⌘ chord).
      // Below the shortcut checks so a user binding on it still wins.
      const lineDeleteByte = resolveMacLineDeleteByte(e, isMac);
      if (lineDeleteByte !== null) {
        e.preventDefault();
        window.electronAPI.pty.write(ptyId, lineDeleteByte);
        noteUserKeystroke(lineDeleteByte);
        return false;
      }

      // macOS-native clipboard: ⌘C copies the selection, ⌘V pastes. The Ctrl
      // handlers below stay intact, so Ctrl+C still sends SIGINT and the
      // Windows/Linux flow is unchanged. Match physical `code` so it survives a
      // CJK IME (e.key would be a composed jamo / 'Process', not 'c'/'v').
      if (isMac && e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && (e.key === 'c' || e.code === 'KeyC')) {
        const sel = terminal.getSelection();
        if (sel) {
          void copySelectionWithFeedback(terminal, sel, { ptyId });
          return false;
        }
        return true; // no selection → let the OS handle ⌘C
      }
      if (isMac && e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && (e.key === 'v' || e.code === 'KeyV')) {
        if (nativePaste) return false;
        e.preventDefault();
        lastPasteKeydownAt = Date.now(); // blockNativePaste 위: 곧 같이 뜰 native paste를 레이스로 잡는다
        void (async () => {
          const text = await window.clipboardAPI.readText();
          if (text) {
            const modes = (terminal as unknown as { modes?: { bracketedPasteMode?: boolean } }).modes;
            notePaneUserInput(ptyId);
            await pastePtyChunked((d) => window.electronAPI.pty.write(ptyId, d), text, modes);
            return;
          }
          const imgModes = (terminal as unknown as { modes?: { bracketedPasteMode?: boolean } }).modes;
          notePaneUserInput(ptyId);
          await pasteClipboardImage({
            ptyId,
            write: (d) => window.electronAPI.pty.write(ptyId, d),
            bracketedPasteMode: !!imgModes?.bracketedPasteMode,
            screenIsAlternate: terminal.buffer.active.type === 'alternate',
          });
        })().catch(() => { /* Clipboard failures must not escape the key handler. */ });
        return false;
      }

      // Ctrl+C: copy if selection exists, otherwise fall through so the
      // layout-correct encoder below writes SIGINT. Match the LOGICAL letter
      // (Dvorak C is physical I — #1227) with an IME fallback on physical
      // KeyC when `key` is mangled to Process/jamo (Hangul copy).
      // macOS는 복사가 Cmd+C 전담(위 분기)이므로 Ctrl+C는 항상 SIGINT — 선택영역이
      // 남아 있어도 인터럽트를 가로채지 않는다(owner-reported 2026-07-19).
      if (!isMac && resolveCtrlLetterByte(e) === '\x03') {
        const sel = terminal.getSelection();
        if (sel) {
          // main now throws on clipboard failure — await + catch so the
          // user sees an error toast and the selection stays put for retry.
          void copySelectionWithFeedback(terminal, sel, { ptyId });
          return false;
        }
        // no selection → SIGINT via resolveCtrlLetterByte at the end of this handler
      }

      // Ctrl+V: paste from clipboard (use our IPC clipboard, block event
      // so xterm doesn't also paste via browser's native paste event)
      // mac은 Cmd+V가 붙여넣기 전담(위 분기) — Ctrl+V는 readline quoted-insert
      // (verbatim)이므로 PTY로 통과시킨다.
      if (!isMac && resolveCtrlLetterByte(e) === '\x16') {
        if (nativePaste) return false;
        e.preventDefault();
        // isMac 게이트: blockNativePaste 리스너가 비-macOS에선 등록조차 안 되므로(위 참고)
        // 스탬프도 macOS에서만 찍는다 — 안 그러면 나중에 등록 게이트를 넓힐 때 값이 이미
        // 차 있어 X11 middle-click 오검출 위험이 조용히 되살아난다(review-team GLM 발견).
        if (isMac) lastPasteKeydownAt = Date.now();
        void (async () => {
          // Try text first
          const text = await window.clipboardAPI.readText();
          if (text) {
            // Async chunked write — paces IPC, normalizes CRLF to \r so
            // PowerShell does not execute mid-paste, keeps surrogate pairs
            // whole, and wraps the body in bracketed-paste markers when
            // the foreground app enabled DECSET 2004.
            const modes = (terminal as unknown as { modes?: { bracketedPasteMode?: boolean } }).modes;
            notePaneUserInput(ptyId);
            await pastePtyChunked((d) => window.electronAPI.pty.write(ptyId, d), text, modes);
            return;
          }
          // No text — hand the image-only clipboard to the paste helper, which
          // picks the native-key or temp-PNG-path route per setting (#1196).
          const imgModes = (terminal as unknown as { modes?: { bracketedPasteMode?: boolean } }).modes;
          notePaneUserInput(ptyId);
          await pasteClipboardImage({
            ptyId,
            write: (d) => window.electronAPI.pty.write(ptyId, d),
            bracketedPasteMode: !!imgModes?.bracketedPasteMode,
            screenIsAlternate: terminal.buffer.active.type === 'alternate',
          });
        })().catch(() => { /* Clipboard failures must not escape the key handler. */ });
        return false;
      }

      // Ctrl+Shift+C: copy fallback
      if (e.ctrlKey && e.shiftKey && (e.key === 'C' || e.code === 'KeyC')) {
        const sel = terminal.getSelection();
        if (sel) {
          // Note: original handler did NOT clearSelection here. Preserve that
          // behavior — the helper's clearSelection runs on success only,
          // matching the Ctrl+C path; users wanting to keep selection used
          // Ctrl+Shift+C historically without an explicit "keep" toggle. We
          // intentionally still pass the terminal so a successful copy ends
          // up consistent with Ctrl+C.
          void copySelectionWithFeedback(terminal, sel, { ptyId });
        }
        return false;
      }
      // Ctrl+Shift+V: paste fallback
      if (e.ctrlKey && e.shiftKey && (e.key === 'V' || e.code === 'KeyV')) {
        if (nativePaste) return false;
        e.preventDefault();
        if (isMac) lastPasteKeydownAt = Date.now(); // isMac 게이트 이유는 Ctrl+V 분기 주석 참고
        void (async () => {
          const text = await window.clipboardAPI.readText();
          if (text) {
            const modes = (terminal as unknown as { modes?: { bracketedPasteMode?: boolean } }).modes;
            notePaneUserInput(ptyId);
            await pastePtyChunked((d) => window.electronAPI.pty.write(ptyId, d), text, modes);
            return;
          }
          const imgModes = (terminal as unknown as { modes?: { bracketedPasteMode?: boolean } }).modes;
          notePaneUserInput(ptyId);
          await pasteClipboardImage({
            ptyId,
            write: (d) => window.electronAPI.pty.write(ptyId, d),
            bracketedPasteMode: !!imgModes?.bracketedPasteMode,
            screenIsAlternate: terminal.buffer.active.type === 'alternate',
          });
        })().catch(() => { /* Clipboard failures must not escape the key handler. */ });
        return false;
      }

      // #2136 — Ctrl+Alt+letter on Windows. xterm reads it as AltGr and sends
      // nothing when the layout has no AltGr character for the key; write the
      // ESC + control byte xterm sends on Linux and macOS. Shortcuts and custom
      // keybindings already returned above. Kitty is off on Windows
      // (kittyKeyboardForHost), so the legacy form is the pane's form.
      const ctrlAltBytes = resolveCtrlAltLetterBytes(e, xtermIsWindows);
      if (ctrlAltBytes) {
        e.preventDefault();
        window.electronAPI.pty.write(ptyId, ctrlAltBytes);
        noteUserKeystroke(ctrlAltBytes);
        return false;
      }

      // #1227 — remaining Ctrl+letters (SIGINT, EOF, Ctrl+Z, …). xterm encodes
      // these from keyCode, which is the QWERTY position, so a Dvorak Ctrl+C
      // became Ctrl+I. Write the logical control byte ourselves. App shortcuts
      // and clipboard chords already returned above.
      // A pane that pushed kitty flags gets these from xterm's encoder, which
      // names the logical key too (`CSI 99;5u` for Ctrl+C on any layout).
      if (xtermEncodesKey(e, kittyNegotiated())) return true;
      const ctrlByte = resolveCtrlLetterByte(e);
      if (ctrlByte) {
        e.preventDefault();
        window.electronAPI.pty.write(ptyId, ctrlLetterForPane(ctrlByte));
        noteUserKeystroke(ctrlByte);
        return false;
      }

      return true;
    };

    // Right-click behavior (Windows Terminal style):
    //  • On a link → show small context menu (open / copy link)
    //  • Selection present → copy (keep selection), no menu
    //  • Otherwise → paste immediately, no menu
    // `lastRightClickCopyAt` records when the most recent right-click copy ran
    // so the paste branch can suppress a paste that lands within
    // RIGHT_CLICK_PASTE_SUPPRESS_MS — the fix for the copy↔paste collision.
    let lastRightClickCopyAt = 0;
    // Named, and removed on teardown (#1002): this listener lives on
    // terminal.element, which survives a park. terminal.dispose() used to take
    // the element with it, so an anonymous handler was safe; with adoption it
    // is not — each restructure would stack another handler, and one
    // right-click would paste the clipboard into the shell once per split.
    const onTerminalContextMenu = (e: MouseEvent) => {
      e.preventDefault();

      // Detect if right-click target is a link element
      let linkUrl: string | null = null;
      const target = e.target as HTMLElement | null;
      if (target) {
        const anchor = target.closest('a[href]') as HTMLAnchorElement | null;
        if (anchor) linkUrl = anchor.href;
      }

      const sel = terminal.getSelection();

      // Link → defer to host (renders ContextMenu)
      if (linkUrl && onContextMenuRef.current) {
        onContextMenuRef.current({
          x: e.clientX,
          y: e.clientY,
          hasSelection: !!sel,
          selectedText: sel || '',
          linkUrl,
        });
        return;
      }

      // Selection → copy, KEEP selection (no menu). We deliberately do NOT
      // clear the selection here: the old async clearSelection() created a
      // window where a fast second right-click saw an empty selection and
      // pasted. Cancel any pending debounced auto-copy so this is the single
      // authoritative clipboard write for the selection, and stamp the copy
      // time so the paste branch can reject an immediately-following click.
      if (sel) {
        lastRightClickCopyAt = Date.now();
        autoCopy.dispose();
        void copySelectionWithFeedback(terminal, sel, { keepSelection: true, ptyId });
        return;
      }

      // Foreground app owns the mouse (xterm mouseTrackingMode is non-'none' —
      // x10/vt200/drag/any, i.e. DECSET 9/1000/1002/1003): a plain right-click
      // already reaches the app as a mouse event, so wmux must NOT also paste —
      // that double-handling is the reported right-click double-paste.
      // Shift+right-click forces wmux's own paste (the suppression guard below
      // honours Shift too), matching Windows Terminal's Shift-override.
      const mouseMode = (terminal as unknown as { modes?: { mouseTrackingMode?: string } })
        .modes?.mouseTrackingMode ?? 'none';
      if (mouseMode !== 'none' && !e.shiftKey) {
        return;
      }

      // No selection, no link → paste immediately (text or image). Guard:
      // if a right-click copy just happened, this contextmenu is almost
      // certainly a stray repeat of the copy gesture (double right-click, or
      // the selection got wiped by incoming PTY data between two intentional
      // clicks). Suppressing the paste here is what kills the reported
      // copy↔paste collision. A held Shift is a deliberate paste, so it
      // bypasses this suppression — keeping Shift+right-click a true override.
      if (!e.shiftKey && Date.now() - lastRightClickCopyAt < RIGHT_CLICK_PASTE_SUPPRESS_MS) {
        return;
      }
      void (async () => {
        const modes = (terminal as unknown as { modes?: { bracketedPasteMode?: boolean } }).modes;

        // Text first, image fallback — matches the Ctrl+V handler. Browsers
        // populate clipboards with BOTH text/plain and a selection-screenshot
        // PNG when copying paragraphs; image-first would silently swap the
        // text out for a PNG path here, which is almost never the user's
        // intent. Image-only clipboards (Snipping Tool / PrtSc / image
        // editors) flow through pasteClipboardImage, which either hands the
        // agent its own image-paste key (a real inline image) or falls back to
        // the temp-PNG path — quoted on spaces and wrapped in bracketed-paste
        // sequences when the foreground app supports them, so the path is
        // recognized as a single paste rather than streamed character-by-
        // character.
        const text = await window.clipboardAPI.readText();
        if (text) {
          // Async chunked write: paces the IPC queue so the conpty input
          // pipe drains between chunks, normalizes line endings to \r so
          // PowerShell does not execute mid-paste, keeps surrogate pairs
          // whole, and wraps the body in bracketed-paste markers when
          // the foreground app enabled DECSET 2004.
          notePaneUserInput(ptyId);
          await pastePtyChunked((d) => window.electronAPI.pty.write(ptyId, d), text, modes);
          return;
        }

        notePaneUserInput(ptyId);
        await pasteClipboardImage({
          ptyId,
          write: (d) => window.electronAPI.pty.write(ptyId, d),
          bracketedPasteMode: !!modes?.bracketedPasteMode,
          screenIsAlternate: terminal.buffer.active.type === 'alternate',
        });
      })().catch((err) => console.error('[wmux:clipboard] right-click error:', err));
    };
    terminal.element?.addEventListener('contextmenu', onTerminalContextMenu);

    // Drag-and-drop is handled globally in preload via webUtils.getPathForFile()

    // Forward user input to PTY and track commands for palette history.
    //
    // `onData` is the catch-all for input that did not flow through our
    // explicit paste handlers — Shift+Insert, OS menu paste, middle-click
    // paste on Linux/macOS, IME commits, and normal keystrokes all land
    // here. Normal keystrokes are 1-4 code units and ship as a single
    // IPC write; anything larger is almost certainly an xterm-native
    // paste that bypassed our chunker, so route it through
    // `chunkOnDataIfNeeded` to pace the IPC queue and avoid the 100KB
    // silent backstop in `pty.handler.ts`. The helper preserves xterm's
    // own bracketed-paste markers if it pre-wrapped the payload.
    let inputBuffer = '';
    // onData carries the user's input AND xterm's own answers to queries in
    // the output (DA1/DA2, cursor and status reports, kitty keyboard flags,
    // colour reports), which a program sends whether or not anyone looks at
    // the pane. Both go to the PTY; only the user's input counts as typing.
    const userInput = markUserInput(terminal as unknown as UserInputTerminal);
    const onDataDisposable = terminal.onData((data) => {
      // Consumed first, before any early return, so the signal of one chunk
      // can never carry over to the next.
      const fromUser = userInput.consume();
      // #1794: a reset is owed for leaked mouse / focus modes but has not
      // applied yet (process truth pending, or queued behind output): the
      // reports are the dead TUI's, not the shell's. Before anything else.
      if (promptModeGuard.dropsReport(data)) return;
      // X6 ②: the user is driving this shell themselves — retract any pending
      // resume offer so the pill can't fire into a session they've moved on in.
      //
      // BUT onData also carries terminal REPORTS that are not user typing:
      // focus-tracking (CSI I / CSI O), which xterm emits every time the pane
      // mounts or refocuses (a recovered agent pane fires CSI I on mount, which
      // cleared the resume pill the instant it hydrated), and every reply to a
      // query. Neither carries xterm's user-input signal. The focus check by
      // shape stays for a terminal without that signal.
      if (fromUser && data !== '\x1b[I' && data !== '\x1b[O') {
        noteUserKeystroke(data);
      } else if (interruptKeystrokes.observe(ptyId, data)) {
        // Not user input, but the interrupt detector still consumes every
        // chunk: a report between two ESC taps is "something else" and
        // must cancel the double-tap. (Pre-#1228 this observe ran
        // unconditionally — the split keeps that contract while the pill /
        // watchdog / scheduler side effects stay gated on real input.)
        useStore.getState().clearSurfaceTurnOpen(ptyId);
      }
      void chunkOnDataIfNeeded(
        (d) => window.electronAPI.pty.write(ptyId, d),
        data,
      ).catch((err) => console.error('[wmux:onData] chunk write failed:', err));

      // A reply is not part of a command the user typed.
      if (!fromUser) return;
      if (data === '\r' || data === '\n') {
        const cmd = inputBuffer.trim();
        if (cmd.length > 1) {
          useStore.getState().addRecentCommand(cmd);
        }
        inputBuffer = '';
      } else if (data === '\x7f' || data === '\b') {
        // Backspace
        inputBuffer = inputBuffer.slice(0, -1);
      } else if (data.length === 1 && data.charCodeAt(0) >= 32) {
        // Printable character
        inputBuffer += data;
      } else if (data.length > 1 && !data.startsWith('\x1b')) {
        // Pasted text (not escape sequence)
        inputBuffer += data;
      }
    });

    // Deferred PTY listener references — connected after scrollback restore
    let removeDataListener: (() => void) | null = null;
    let removeExitListener: (() => void) | null = null;
    // Phase A — A6 cold-start race fix (codex review P2 #2, session
    // 019e2af8). When `.txt` restore lands before daemon mode flips, the
    // race-cancel guard inside scrollback.load().then() does nothing
    // (`isDaemonModeActive()` is still false). The stale `.txt` content
    // is then written into the terminal and a subsequent daemon connect
    // would replay the daemon RingBuffer on top, recreating the composed
    // scrollback corruption A6 is meant to prevent.
    //
    // Track whether `.txt` content was actually written, and if so listen
    // for `daemon:connected` — when it fires, clear + reset the terminal
    // before SessionPipe replay arrives, so the daemon flush lands on a
    // fresh xterm with no stale prefix.
    // #1002 — has the scrollback restore finished with this terminal? The park
    // decision reads it: the restore's own callbacks bail on
    // `terminalRef.current !== terminal`, so parking mid-restore drops both the
    // `.txt` content and the pendingData buffered behind it, and the adopting
    // mount skips the restore entirely — a pane with no history that the
    // autosave then writes back over the file it lost.
    let restoreSettled = !(scrollbackFile && !adopted && !carry);
    let settleRestore: () => void = () => undefined;
    restoreSettledRef.current = restoreSettled ? Promise.resolve() : new Promise<void>((resolve) => { settleRestore = resolve; });
    let didRestoreTxt = false;
    let removeDaemonConnectedForRestore: (() => void) | null = null;
    // Flush-marker reset gating (see docs/internal/scrollback-restore-design.md).
    // The previous unconditional `terminal.reset()` on `daemon.onConnected`
    // wiped the .txt-cache replay even when the daemon then sent zero bytes
    // (cap-skipped session or fresh create). Two flags coordinate the new
    // gate: `pendingFlushReset` means "daemon connected after .txt was
    // restored — we owe a verdict once flush bytes are known";
    // `lastFlushRecoveredBytes` caches the verdict for the inverse race
    // (flush arrives before daemon.onConnected fires).
    let pendingFlushReset = false;
    let lastFlushRecoveredBytes: number | null = null;
    let removeFlushListener: (() => void) | null = null;
    // Stale-replay mode reset (see ../../shared/terminal/staleReplayModeReset.ts): a
    // recovered session's ring replay re-executes the dead agent's DECSET
    // arming (mouse/focus/paste reporting) into xterm, so the fresh shell's
    // pane emits mouse reports that both dismiss the resume pill (onData
    // "user typed" heuristic) and land in the shell as junk input. After a
    // replaying flush, ask the daemon how much of that state this pane has
    // earned the right to clear (staleReplayResetLevel) and write only that
    // much, terminal-side only. A pane whose SHELL is alive gets the mouse
    // subset — clearing ?2004 there desynchronizes wmux's paste wrapping from
    // the shell and turns a multi-line paste into N executed commands. The
    // pty.list round-trip doubles as ordering: by the time it resolves, the
    // replay bytes are already queued into xterm, so the resets always land
    // after the sequences they cancel. Gating on the daemon (not the
    // renderer's resumeHint slice) avoids the boot race where the flush
    // completes before AppLayout has hydrated the hint.
    // `write` defaults to xterm itself. A replay still retained in the output
    // scheduler (a hidden pane's first flush, below) has not reached xterm,
    // so its resets must queue behind it instead.
    // A stale PowerShell prompt can turn wheel events into history keys while a child still owns the mouse.
    const resetStaleReplayModes = (recoveredBytes: number, write: (data: string) => void = (data) => terminal.write(data)) => {
      if (recoveredBytes <= 0) return;
      void window.electronAPI.pty.list().then(async (sessions) => {
        const session = sessions.find((s) => s.id === ptyId);
        const level = staleReplayResetLevel(session);
        if (level === 'none') return;
        if (level === 'mouse' && session?.agentProcessAlive && hasProcessTruth
          && window.electronAPI.platform === 'win32' && !isWslShell(session.shell)) {
          const tree = await window.electronAPI.pty.resources([ptyId]).catch(() => undefined);
          if (tree?.[ptyId]?.image) return;
        }
        if (terminalRef.current !== terminal) return;
        write(level === 'full' ? STALE_REPLAY_INPUT_MODE_RESETS : STALE_REPLAY_ALIVE_SHELL_RESETS);
        write(STALE_REPLAY_DISPLAY_RESETS);
      }).catch(() => { /* best-effort — a transient list failure just skips the reset */ });
    };
    // Cold-park reveal: the swap from a painted cold frame to the daemon
    // replay (coldFrame.ts). Idle unless this mount painted one.
    const warmSwap = new WarmFrameSwap();
    // A cold frame taken at mount whose width the first fit did not match yet
    // (see the paint below); null once painted, given up, or overtaken by output.
    let deferredColdFrame: ColdFrame | null = null;
    // The deferred frame was taken at the first reveal of a dirty pane: the
    // reveal resync, not warmSwap, swaps the replay in over it.
    let deferredOverDirty = false;
    // A flush marker reached this mount: too late to arm a frame at reveal.
    let attachSettled = false;
    // Phase 3: settle an in-flight resync when its replay flush completes.
    // The reset goes FIRST, in the stream: the replay bytes were held in the
    // resync buffer (never handed to xterm), so nothing can parse between the
    // reset and them — the held replay lands on the clean buffer. Returns
    // true when the flush belonged to a resync (callers skip their normal
    // verdict logic).
    //
    // Cold-park reveal follow-up: the reset used to be a synchronous
    // terminal.reset() while the replay parsed in a later task, so a render
    // could land in between and paint the empty screen for a frame or two.
    // REPAINT_BEGIN is RIS (the same Terminal.reset() xterm runs for
    // terminal.reset(), so modes, cursor and buffers end up identical) plus a
    // DEC 2026 hold parsed in the same call; REPAINT_END releases the
    // finished screen. Bytes xterm had already been handed now parse before
    // the RIS and are wiped with the stale screen, instead of after it.
    // The prompt-mode guard is reset when the RIS has actually been parsed
    // (its write callback), which is the "next to terminal.reset()" point its
    // contract asks for.
    const completeResyncFromFlush = (recoveredBytes: number): boolean => {
      const st = resyncRef.current;
      if (!st.pending) return false;
      // The flush recovered nothing: the ring was empty, or main dropped a
      // replay too large to hold (sessionPipeStreamScanner). Wiping the
      // screen for nothing would leave a blank pane marked clean: keep it,
      // write what was held, and leave it stale like any failed resync.
      if (recoveredBytes <= 0 && !st.buffer.some((chunk) => chunk.replay)) {
        abortResync('flush-recovered-nothing');
        return true;
      }
      st.pending = false;
      if (st.timer) { clearTimeout(st.timer); st.timer = null; }
      st.degradedUntil = 0;
      setPaneSyncUi(ptyId, null);
      // One settlement event per resync, labelled by the path that actually
      // delivered it: 'dirty-raw-fallback' when pty.resync fell back to the
      // raw pty.reconnect replay, 'dirty-snapshot' otherwise.
      const mechanism = st.viaRawFallback ? 'dirty-raw-fallback' : 'dirty-snapshot';
      st.lastMechanism = st.viaRawFallback ? 'raw' : st.mode;
      st.viaRawFallback = false;
      console.log(`[wmux:reveal] ptyId=${ptyId} mechanism=${mechanism} recoveredBytes=${recoveredBytes} buffered=${st.bufferedChars} chunks=${st.buffer.length}`);
      // #1256: same viewport-preservation contract as paintDeadSnapshot —
      // the reset below snaps to bottom, and a user scrolled up in the pane
      // must stay where they were after the recovered screen lands.
      // The first repaint after an engine swap restores what the old terminal
      // showed: its scroll offset, its bookmarks, its kitty flags (R7).
      const swapFinish = takeSwapFinish(terminal);
      const fromBottom = Math.max(0, terminal.buffer.active.baseY - terminal.buffer.active.viewportY, swapFinish?.fromBottom ?? 0);
      discardTerminalOutput(terminal); // stale retained backlog + dirty flag
      warmSwap.cancel(); // this repaint replaces any pending cold frame
      // The RIS disposes every marker. Measure the scrollback bookmarks once
      // the bytes ahead of it have parsed, and put them back after the replay.
      let restoreBookmarks: ((target: Terminal) => void) | null = swapFinish ? swapFinish.restoreBookmarks : null;
      const measureBookmarks = () => {
        if (swapFinish) return;
        try { restoreBookmarks = keepBookmarksAcrossRepaint(terminal, ptyId, useStore); } catch { /* disposed mid-repaint — teardown owns cleanup */ }
      };
      terminal.write('', measureBookmarks);
      terminal.write(REPAINT_BEGIN, () => { shellPromptModeResetFor(terminal)?.reset(); });
      // The scanner labels every held chunk at its source. Historical bytes
      // are muted for their exact parse lifetime; live output is not muted.
      // END goes before an escape sequence the replay ends inside, which the
      // next live bytes finish (splitTrailingEscape).
      const held = splitTrailingEscape(st.buffer);
      // Kitty flags go right after the replayed snapshot, so live output that
      // came after it still changes them as it did. The RIS pops them, and a
      // replay cut from the ring rarely holds the program's push: the flags
      // in force before it come back, unless the replay negotiates its own,
      // or the folded state says the program has popped them since in output
      // xterm never parsed (a hidden pane's discarded backlog). Negotiations
      // in output a behind pipe dropped arrive live after the marker.
      const replayNegotiates = held.complete.some((chunk) => chunk.replay && KITTY_NEGOTIATION.test(chunk.data));
      const kittyFlags = swapFinish ? swapFinish.kittyFlags
        : replayNegotiates || !keyboardRef.current.kitty ? 0 : xtermKittyFlags(terminal) ?? 0;
      let kittyAfter = -1;
      if (kittyFlags > 0) held.complete.forEach((chunk, i) => { if (chunk.replay) kittyAfter = i; });
      held.complete.forEach((chunk, i) => {
        writePtyDataImmediately(terminal, chunk, replayMuteRef.current);
        if (i === kittyAfter) terminal.write(kittyRestoreFlags(kittyFlags));
      });
      terminal.write(REPAINT_END);
      if (kittyFlags > 0 && kittyAfter < 0) terminal.write(kittyRestoreFlags(kittyFlags));
      if (held.pending) writePtyDataImmediately(terminal, held.pending, replayMuteRef.current);
      // The scheduler's query splitter was discarded above; give it the
      // unfinished tail xterm now holds, so the live bytes that finish it are
      // still recognised as a query.
      if (held.pending) noteTerminalDirectWrite(terminal, held.pending.data);
      terminal.write('', () => {
        try { restoreBookmarks?.(terminal); } catch { /* disposed mid-restore — teardown owns cleanup */ }
      });
      if (fromBottom > 0) {
        // Trailing empty write = parse barrier (callbacks fire in write
        // order); scrollToLine only after the recovered screen is parsed and
        // baseY is final. See the identical block in paintDeadSnapshot.
        terminal.write('', () => {
          try {
            terminal.scrollToLine(Math.max(0, terminal.buffer.active.baseY - fromBottom));
          } catch { /* disposed mid-restore — teardown owns cleanup */ }
        });
      }
      st.buffer.length = 0;
      st.bufferedChars = 0;
      resetStaleReplayModes(recoveredBytes);
      // #1255: re-assert DOM-derived geometry past the runFit dedup. The
      // recovered session must get the real size even if the renderer's
      // lastSentCols cache already "matches" — a transient sub-floor fit
      // could have left the daemon pinned at its MIN_SAFE_COLS clamp while
      // the cache believed otherwise. sendResize carries no dedup.
      const dims = proposedSafeDimensions(fitAddon, container);
      if (dims) sendResize(ptyId, dims.cols, dims.rows);
      st.resolvers.splice(0).forEach((r) => r());
      return true;
    };
    let firstDataFired = false;
    const fireFirstData = () => {
      if (!firstDataFired) {
        firstDataFired = true;
        onFirstDataRef.current?.();
      }
    };
    // X6 ②: the resume pill becomes clickable only after data arrives through
    // the PTY pipe — daemon RingBuffer replay qualifies because the recovered
    // pipe has been health-probed as writable. A local .txt restore calls
    // fireFirstData directly and never reaches markPaneLive.
    const markPaneLive = () => useStore.getState().markPtyReady(ptyId);

    // Restore scrollback from previous session, then connect PTY data listener.
    // Scrollback must be written BEFORE PTY data listener is connected so new
    // output appends after restored content rather than interleaving.
    // Phase 3: route one pty:data event. While a resync replay is in flight
    // the bytes are held out of xterm entirely (the flush-complete handler
    // resets the stale buffer FIRST, then writes them onto the clean one — a
    // direct write here could parse ahead of that reset and be wiped).
    // #929: frame-writer TUIs (codex) end some ?2026 frames with the cursor
    // visibly parked on the status row; render the cursor only at rest. The
    // guard's own show-injection goes through `deliverPtyData` (NOT
    // routePtyData) so it is ordered with queued output but never re-enters
    // the guard.
    const writeReplayOutput = (data: string) => {
      writeReplayed(terminal, data, replayMuteRef.current);
    };
    // #1014: a parked terminal keeps its retained scheduler queue. Rebind its
    // replay writer to this adopting mount's mute ref before that queue drains.
    rebindTerminalOutputWriter(terminal, writeReplayOutput);
    const restingCursor = new RestingCursorGuard((seq) => {
      deliverPtyData({ data: seq, replay: false });
    });
    let revealFirstDataLogged = false;
    const logRevealFirstData = (payload: PtyDataPayload) => {
      if (revealFirstDataLogged) return;
      revealFirstDataLogged = true;
      revealTiming(ptyId, 'first-data', `replay=${payload.replay} chars=${payload.data.length}`);
    };
    // Labs wongtty switch, local mode: which escape sequence the stream
    // written to this terminal ends inside, for a swap that cuts it there
    // (takeUnfinishedRef). Scanned only while a swap can happen.
    let swapScan: IncompleteEscapeSplitter | null = null;
    const routePtyData = (payload: PtyDataPayload) => {
      logRevealFirstData(payload);
      // A local-mode engine swap is serializing this terminal: what arrives
      // now is the new terminal's (the transplant's tail).
      const divert = divertLiveRef.current;
      if (divert) { divert.push(payload); return; }
      const data = restingCursor.process(payload.data);
      if (!isDaemonModeActive() && (instanceEngineRef.current === 'wongtty' || useStore.getState().terminalWongtty)) {
        (swapScan ??= new IncompleteEscapeSplitter(SWAP_SCAN_MAX_HELD)).push(data);
      } else {
        swapScan = null;
      }
      deliverPtyData({ ...payload, data });
    };
    routeLiveRef.current = routePtyData;
    takeUnfinishedRef.current = () => {
      // Pushed back so the scan stays where the terminal's parser is, for a
      // capture the switch flips back past (the pane keeps this terminal).
      const parsed = swapScan?.take() ?? '';
      if (parsed) swapScan?.push(parsed);
      return { parsed, held: restingCursor.takeHeld() };
    };
    const deliverPtyData = (payload: PtyDataPayload) => {
      // Fold before the resync buffer so a mid-resync negotiation still arms
      // the encoding (#1152). Replay is history, not a negotiation: it
      // re-delivers the dead session's `?9001h` on every restart (#1363).
      if (!payload.replay) noteKeyboard(payload.data);
      else if (fixedGeometryRef.current) {
        // A viewer (`fixedGeometry`) never saw the negotiation happen: its
        // replay is a snapshot of the pane's CURRENT state, so it is the
        // negotiation to fold — from scratch, as the snapshot starts over.
        keyboardRef.current = INITIAL_REMOTE_KEYBOARD_STATE;
        noteKeyboard(payload.data);
      } else if (resyncRef.current.pending && resyncRef.current.foldReplay) {
        // A re-flush after the session pipe fell behind carries output this
        // pane never got live. Folded forward, not from scratch: a replay cut
        // from the ring rarely holds the program's startup negotiation, so
        // the state from before survives unless the replay changes it.
        noteKeyboard(payload.data);
      }
      const st = resyncRef.current;
      if (st.pending) {
        st.buffer.push(payload);
        st.bufferedChars += payload.data.length;
        if (st.bufferedChars > RESYNC_BUFFER_MAX_CHARS) abortResync('buffer-overflow');
        return;
      }
      // Cold-park reveal: RIS + DEC 2026 BEGIN in front of the replay's first
      // chunk (coldFrame.ts), past the resting-cursor guard and the hold-out.
      const data = warmSwap.onData(payload.data);
      // Output scheduler (multi-workspace stutter fix): visible panes write
      // directly (old path, zero added latency); hidden panes are batched —
      // or, with retention on (daemon sessions), queued without ever being
      // parsed. glyphRepaint counts bytes at actual hand-off (its contract is
      // "terminal.write was CALLED"), not at IPC receipt.
      const retain = hiddenRetentionActive();
      if (!isVisibleRef.current) logRetentionGateOnce(retain);
      // Only output this pane parses now holds its program back (outputFlow.ts).
      if (isVisibleRef.current && windowShown()) trackOutput(ptyId);
      writeTerminalOutput(terminal, data, {
        foreground: isVisibleRef.current,
        retainWhenHidden: retain,
        onWritten: (chars) => { glyphRepaint.onData(chars); outputWritten(ptyId); },
        onParsed: (chars) => outputParsed(ptyId, chars, getQueuedCharCount(terminal) === 0),
        write: payload.replay ? writeReplayOutput : undefined,
        ptyId,
        // Recent input is the scheduler's own check (noteTerminalInput).
        capped: isFocusedRef.current === undefined
          ? undefined
          : !(isFocusedRef.current || pointerInsideRef.current || domFocusRef.current || terminal.hasSelection()),
      });
    };
    // Write what the cold-frame swap owes at a flush marker (or after held
    // payloads), through the scheduler so it stays behind the replay bytes it
    // closes — queued, retained or discarded together with them.
    // The exit marker. Through the scheduler so it cannot overtake output
    // still queued for this (possibly hidden) pane; while a local engine swap
    // holds this terminal's output, behind that output, wherever it lands.
    const writeExitMarker = (exitCode: number) => {
      const marker = `\r\n${t('terminal.exitedBracket', { code: exitCode })}\r\n`;
      const divert = divertLiveRef.current;
      if (divert) { divert.push({ data: marker, replay: false }); return; }
      writeTerminalOutput(terminal, marker, {
        foreground: isVisibleRef.current,
        retainWhenHidden: hiddenRetentionActive(),
      });
    };
    const writeSwapBytes = (bytes: string | null) => {
      if (bytes === null) return;
      writeTerminalOutput(terminal, bytes, {
        foreground: isVisibleRef.current,
        retainWhenHidden: hiddenRetentionActive(),
      });
    };

    const connectPty = () => {
      // Sidebar idle badge: stamp "this surface produced output" at most once
      // per 30 s. Plain-shell output never trips the daemon ActivityMonitor's
      // 2000-bytes/3s 'running' gate, so without this a shell-only workspace
      // would read as idle-forever. Throttled with a closure timestamp so the
      // zustand write (and its subscriber re-renders) stays off the hot path.
      let lastOutputStampAt = 0;
      removeDataListener = ptyDataDispatcher.register(ptyId, (payload) => {
        routePtyData(payload);
        fireFirstData();
        markPaneLive();
        const now = Date.now();
        if (now - lastOutputStampAt >= 30_000) {
          lastOutputStampAt = now;
          useStore.getState().stampSurfaceOutput(ptyId);
        }
      });

      removeExitListener = ptyExitDispatcher.register(ptyId, (exitCode) => {
        // A later resize must not paint a cached live screen over the marker,
        // and a painted one still waiting for its replay goes now: that
        // replay's RIS would wipe the marker (coldFrame.ts).
        deferredColdFrame = null;
        if (warmSwap.phase === 'warm') { warmSwap.cancel(); writeSwapBytes(FULL_RESET); }
        writeExitMarker(exitCode);
      });
    };

    // Cold-park reveal: a fresh daemon-mode mount of a pane this renderer
    // disposed earlier paints the screen that pane last showed, right now,
    // instead of an empty pane for as long as the daemon takes to rebuild and
    // ship its snapshot. warmSwap then swaps the replay in over it without an
    // empty frame (coldFrame.ts). Only after a real fit at the cached width:
    // a frame written at another width wraps (see coldFrameFits). Viewer
    // panes (fixedGeometry) mirror another pane's grid and are left alone.
    // Taken only by a mount that can paint it now or defer it to a resize. A
    // hidden mount (every background workspace at startup) has no fit and
    // leaves it in the cache for its first reveal (coldFrameRevealRef below).
    const coldFrameEligible = !adopted && !fixedGeometryRef.current && isDaemonModeActive();
    const coldFrame = coldFrameEligible && initialFitRan
      ? takeColdFrame(ptyId)
      : null;
    const paintColdFrame = coldFrame !== null && initialFitRan && coldFrameFits(coldFrame, terminal.cols);
    if (paintColdFrame) {
      terminal.write(coldFrame.frame);
      // An engine swap's own resync swaps its replay in over the frame
      // (completeResyncFromFlush), like a reveal resync over a dirty pane.
      if (!carry) warmSwap.painted();
      // The pane has its screen: drop the "Restoring session..." overlay a
      // scrollbackFile pane raises until first data (same as an adoption).
      fireFirstData();
    }
    // The first fit runs before the WebGL renderer is in, with the DOM
    // renderer's measured cell; WebGL then rounds the cell to whole device
    // pixels and refits. At 125 % scaling an 8.2 px cell becomes 8 px, so a
    // pane captured at 118 columns mounts at 115 and reaches 118 a frame or
    // two later, long before the replay. Keep a frame the first fit did not
    // match and paint it at the first resize to its width, unless PTY output
    // was routed to this mount first (revealFirstDataLogged) or the attach
    // settled (the flush listeners drop it).
    const paintDeferredColdFrame = (cols: number) => {
      const frame = deferredColdFrame;
      if (!frame || !coldFrameFits(frame, cols)) return;
      // Over a dirty pane, too late once the reveal resync settled or gave up
      // (its replay owns the screen); elsewhere once output was routed here.
      if (deferredOverDirty ? !resyncRef.current.pending : revealFirstDataLogged) return;
      deferredColdFrame = null;
      terminal.write(frame.frame);
      // The resync's own RIS + 2026 hold swaps its replay in over the frame
      // (completeResyncFromFlush).
      if (!deferredOverDirty) warmSwap.painted();
      fireFirstData();
      revealTiming(ptyId, 'cold-frame-painted', `${cols}x${terminal.rows}`);
    };
    let deferredColdFrameResize: { dispose(): void } | null = null;
    const deferColdFrame = (frame: ColdFrame, overDirty: boolean) => {
      deferredColdFrame = frame;
      deferredOverDirty = overDirty;
      deferredColdFrameResize ??= terminal.onResize(({ cols }) => paintDeferredColdFrame(cols));
    };
    if (coldFrame !== null && !paintColdFrame && initialFitRan) deferColdFrame(coldFrame, false);
    // First reveal of a pane mounted hidden: the workspace switch shows it
    // without a remount, so the visibility effect takes its frame here and
    // paints it after the reveal fit, like a frame the first fit missed.
    let coldFrameAwaitsReveal = coldFrameEligible && !initialFitRan;
    coldFrameRevealRef.current = {
      arm: () => {
        if (!coldFrameAwaitsReveal) return;
        coldFrameAwaitsReveal = false;
        // Taken either way: this mount owns the pane's screen from here. Only
        // painted over a screen nothing real reached: a boot replay retained
        // while hidden and discarded (dirty; the reveal resync repaints from
        // RIS), or no output and no flush marker yet.
        const frame = takeColdFrame(ptyId);
        const dirty = isTerminalDirty(terminal);
        if (frame && (dirty || (!revealFirstDataLogged && !attachSettled))) deferColdFrame(frame, dirty);
      },
      paint: () => paintDeferredColdFrame(terminal.cols),
    };
    if (isVisibleRef.current) {
      if (!adopted) revealTimingT0.set(ptyId, performance.now());
      else revealTimingT0.delete(ptyId);
      console.log(`[wmux:reveal-timing] ptyId=${ptyId} stage=mount +0.0ms mode=${adopted ? 'adopted' : 'fresh'} cachedFrame=${paintColdFrame ? 'yes' : coldFrame ? `deferred(${coldFrame.cols}x${coldFrame.rows}->${terminal.cols}x${terminal.rows})` : coldFrameAwaitsReveal ? 'unfitted' : 'no'}`);
    }

    // #1002: an adopted terminal carries its own buffer across the restructure,
    // so the `.txt` restore below would write a second copy of the scrollback
    // over the screen it is meant to reproduce. It takes the fresh-terminal
    // branch instead: listeners and registry, no replay.
    // An engine swap (carry) has the session's content coming from its resync
    // or its transplant, never from the .txt cache.
    if (scrollbackFile && !adopted && !carry) {
      // Register PTY listeners immediately to avoid data loss during scrollback load.
      // scrollback.load() is async (IPC round-trip). If PTY sends data before it
      // resolves, connectPty() would not yet be called and data would be lost.
      // Instead, buffer incoming data and flush after scrollback is written.
      const pendingData: PtyDataPayload[] = [];
      let scrollbackLoaded = false;

      removeDataListener = ptyDataDispatcher.register(ptyId, (payload) => {
        if (!scrollbackLoaded) {
          pendingData.push(payload);
          return;
        }
        // Same routing as connectPty (resync hold-out + scheduler).
        routePtyData(payload);
        fireFirstData();
        markPaneLive();
      });

      removeExitListener = ptyExitDispatcher.register(ptyId, (exitCode) => {
        // See the connectPty exit listener.
        deferredColdFrame = null;
        if (warmSwap.phase === 'warm') { warmSwap.cancel(); writeSwapBytes(FULL_RESET); }
        writeExitMarker(exitCode);
      });

      // Listen for the daemon's flush-complete signal. Two-way race:
      //  - Flush arrives first: cache `recoveredBytes`; the
      //    `daemon.onConnected` callback below reads it when it fires.
      //  - Flush arrives second: the callback set `pendingFlushReset=true`;
      //    we apply the verdict now.
      removeFlushListener = ptyFlushDispatcher.register(ptyId, (recoveredBytes) => {
        if (terminalRef.current !== terminal) return;
        revealTiming(ptyId, 'flush-complete', `recoveredBytes=${recoveredBytes} swap=${warmSwap.phase}`);
        revealTimingT0.delete(ptyId);
        deferredColdFrame = null; // the attach is settled: too late for a cosmetic frame
        attachSettled = true;
        if (completeResyncFromFlush(recoveredBytes)) return;
        // Cold-park reveal: close the swap opened in front of the replay
        // (or drop the cached frame when nothing was replayed).
        writeSwapBytes(warmSwap.onFlush(recoveredBytes));
        // Phase 3 deferral: hidden + retention means the replay just rode
        // pty.onData into the retained queue — flushing it here is exactly
        // the boot flood retention exists to remove. recoveredBytes>0 →
        // discard + dirty (the reveal resync replays a clean copy over a
        // reset buffer, which also subsumes the .txt verdict below);
        // recoveredBytes=0 → nothing replayed, nothing to do until reveal.
        if (!isVisibleRef.current && hiddenRetentionActive()) {
          lastFlushRecoveredBytes = recoveredBytes;
          pendingFlushReset = false;
          if (recoveredBytes > 0) markTerminalDirty(terminal);
          return;
        }
        // Restore the pre-scheduler precondition: replay bytes that arrived
        // via pty.onData may still sit in the output scheduler (hidden pane).
        // reset()/resetStaleReplayModes assume they were already handed to
        // xterm — hand them over now, in order, exactly as the old direct
        // write path did.
        flushTerminalOutput(terminal);
        lastFlushRecoveredBytes = recoveredBytes;
        if (pendingFlushReset) {
          pendingFlushReset = false;
          if (recoveredBytes > 0) {
            terminal.reset();
            shellPromptModeResetFor(terminal)?.reset();
          }
        }
        resetStaleReplayModes(recoveredBytes);
      });

      // Fix 0 (round 3) — all listeners (pty.onData, pty.onFlushComplete,
      // pty.onExit) are now wired, which is the precondition for triggering
      // pty.reconnect (the replay must land on registered listeners, never
      // before mount as AppLayout.reconcile used to do).
      // Fix D (2026-05-30) — the actual reattach moved to the dedicated
      // daemon-mode effect below so it fires whether daemon mode is active at
      // mount OR connects later (the fresh-daemon-spawn startup race that left
      // panes blank with no replay). That effect runs after this mount effect,
      // so the listeners above are already registered when it reconnects.

      window.electronAPI.scrollback.load(scrollbackFile).then((content) => {
        // Skip the entire branch if the terminal was disposed during the
        // async IPC round-trip. Without this, the pendingData flush below
        // would write into a torn-down terminal on fast unmount + remount
        // (e.g. workspace switch mid-restore).
        if (terminalRef.current !== terminal) return;
        // Phase A — A6. Race cancel: if daemon mode activated between the
        // scrollback.load() call and now, discard the .txt content. The
        // daemon SessionPipe replay will provide authoritative scrollback
        // and writing the stale .txt here would compose it with that
        // replay (via the divider below), producing visibly broken output.
        // Pending PTY data still flushes through unchanged.
        const restored = isDaemonModeActive() ? null : content;
        if (restored) {
          // Restored scrollback is the oldest replay of all — bytes from a
          // previous run of this pane. Muted (#998).
          writeReplayed(terminal, restored, replayMuteRef.current);
          // Do not fold restored scrollback into keyboardRef: those bytes
          // are from a previous run. A leftover ?9001h would make Shift+Enter
          // send win32-input-mode to the fresh shell (#1228 review). Live
          // PTY data still folds through deliverPtyData.
          // #952: the fresh PTY about to connect starts from an empty ConPTY
          // whose absolute coordinates begin at row 1 — restored rows left in
          // the viewport get overdrawn by its first absolute repaint
          // (PSReadLine line editing, TUI redraws). The seam scrolls the
          // restored screen fully into scrollback and homes the cursor so the
          // new prompt lands on the empty viewport both sides agree on; the
          // history sits intact one wheel-notch above. (Replaces the old
          // \r\n divider, which left the restored screen in the viewport.)
          terminal.write(restoreSeam(terminal.rows));
          fireFirstData();
          didRestoreTxt = true;
          // Arm the late-connect clear. If daemon mode activates after this
          // moment, the reset only fires when the daemon actually has
          // authoritative scrollback to replay (recoveredBytes > 0).
          // Two race outcomes are handled:
          //   1. Flush already arrived (lastFlushRecoveredBytes != null):
          //      apply its verdict immediately.
          //   2. Flush hasn't arrived: set pendingFlushReset so the
          //      flush-complete listener applies the verdict later.
          // recoveredBytes=0 (cap-skipped session or fresh create) leaves
          // the .txt cache on screen — degraded gracefully instead of
          // wiping to a blank prompt.
          removeDaemonConnectedForRestore = onDaemonConnected(() => {
            if (!didRestoreTxt) return;
            if (terminalRef.current !== terminal) return;
            didRestoreTxt = false;
            if (lastFlushRecoveredBytes !== null) {
              // Same parity flush as onFlushComplete: hand any scheduler-queued
              // bytes to xterm before reset() so the byte order xterm sees is
              // identical to the old direct-write path.
              flushTerminalOutput(terminal);
              if (lastFlushRecoveredBytes > 0) {
                terminal.reset();
                shellPromptModeResetFor(terminal)?.reset();
              }
            } else {
              pendingFlushReset = true;
            }
          });
        }
        scrollbackLoaded = true;
        restoreSettled = true;
        // P0-1 (app-weight review, Codex Eng #1): route the buffered boot
        // bytes through routePtyData — NOT terminal.write — so a hidden
        // boot-restored pane obeys retention (queue, don't parse) and a
        // resync in flight keeps its hold-out ordering. Visible panes write
        // through the scheduler's foreground path, same order as before.
        for (const payload of pendingData) {
          routePtyData(payload);
        }
        // A flush marker that overtook these held payloads left the swap's
        // END owed until now.
        writeSwapBytes(warmSwap.settleHeld());
        if (pendingData.length > 0) { fireFirstData(); markPaneLive(); }
        pendingData.length = 0;
        // Register with the scrollback autosave only after restore
        // completes. Setting it synchronously before the async load lets
        // the 5s autosave tick dump an empty/partial buffer over the
        // previous scrollback file on disk.
        registerTerminal(ptyId, terminal);
        settleRestore();
      }).catch((err) => {
        // Instrumentation: surface the real failure reason. Previously this
        // catch silently swallowed errors, including "No handler registered
        // for 'scrollback:load'" rejections that occur during the main-side
        // IPC handler swap window (daemon connect, src/main/index.ts).
        // Without this log, a failed restore is indistinguishable from a
        // legitimately empty scrollback file, and the next 5s autosave
        // overwrites the previous (intact) file on disk with the fresh PTY
        // prompt — destroying the user's prior session output. The renderer
        // console.error is mirrored into the main-side log file by the
        // webContents `console-message` listener in src/main/index.ts.
        const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
        // eslint-disable-next-line no-console
        console.error(`[useTerminal] scrollback.load FAILED surfaceFile=${scrollbackFile} ptyId=${ptyId} err=${msg}`);
        if (terminalRef.current !== terminal) return;
        scrollbackLoaded = true;
        restoreSettled = true;
        // Same retention-aware routing as the success path above (P0-1).
        for (const payload of pendingData) {
          routePtyData(payload);
        }
        // A flush marker that overtook these held payloads left the swap's
        // END owed until now.
        writeSwapBytes(warmSwap.settleHeld());
        if (pendingData.length > 0) { fireFirstData(); markPaneLive(); }
        pendingData.length = 0;
        registerTerminal(ptyId, terminal);
        settleRestore();
      });
    } else {
      // Local-mode engine swap (R12): the old terminal's serialized screen,
      // then the live output that came after it, then the live pipe.
      const transplant = carry?.transplant ?? null;
      if (carry && transplant) {
        if (transplant.snapshot) writeReplayed(terminal, transplant.snapshot, replayMuteRef.current);
        if (carry.kittyFlags > 0) terminal.write(kittySetFlags(carry.kittyFlags));
        const { fromBottom: transplantFromBottom, restoreBookmarks: transplantBookmarks } = carry;
        terminal.write('', () => {
          try {
            transplantBookmarks?.(terminal);
            if (transplantFromBottom > 0) terminal.scrollToLine(Math.max(0, terminal.buffer.active.baseY - transplantFromBottom));
          } catch { /* disposed mid-restore — teardown owns cleanup */ }
        });
        for (const payload of transplant.tail) routePtyData(payload);
      }
      connectPty();
      // Nothing to restore (fresh terminal, or one adopted with its buffer
      // intact) — register immediately.
      registerTerminal(ptyId, terminal);
      // #1002: an adopted terminal is already showing the session, so the
      // restore overlay Terminal.tsx raises for a scrollbackFile pane has
      // nothing to wait for. Clearing it here instead of leaving it to the 3 s
      // fallback keeps a split from drawing a "restoring" curtain over a screen
      // that never went away — the exact flash this fix exists to remove.
      if (adopted) fireFirstData();
      // Fix D — daemon (re)attach is owned by the daemon-mode effect below
      // (fires at mount if active, or on a later daemon:connected). connectPty
      // above has already registered pty.onData/onExit, so replay lands safely.
      // The daemon flush replays the ring buffer even when there is no .txt to
      // restore (scrollback-restore toggle off), so the stale-mode reset must
      // listen here too — the leaked DECSET arming rides the replay, not the
      // .txt cache.
      removeFlushListener = ptyFlushDispatcher.register(ptyId, (recoveredBytes) => {
        if (terminalRef.current !== terminal) return;
        // This mount's xterm holds nothing yet: a fresh mount (an adopted one
        // carries its screen) whose first attach this is.
        const firstReplayOnEmptyScreen = !adopted && !attachSettled;
        revealTiming(ptyId, 'flush-complete', `recoveredBytes=${recoveredBytes} swap=${warmSwap.phase}`);
        revealTimingT0.delete(ptyId);
        deferredColdFrame = null; // the attach is settled: too late for a cosmetic frame
        attachSettled = true;
        if (completeResyncFromFlush(recoveredBytes)) return;
        // Cold-park reveal: close the swap opened in front of the replay
        // (or drop the cached frame when nothing was replayed).
        writeSwapBytes(warmSwap.onFlush(recoveredBytes));
        // Phase 3 deferral — see the scrollback-branch handler above.
        if (!isVisibleRef.current && hiddenRetentionActive()) {
          // A small first replay stays retained. Marking it dirty would
          // discard it and the live output after it, and the reveal would wait
          // for a resync in the daemon's snapshot queue, blank and not
          // answering the shell's cursor queries meanwhile: every new pane
          // split or fanned out into a background workspace (#2585). On an
          // empty screen the reveal's catch-up flush parses exactly what a
          // visible mount would have. A replay onto a screen that already
          // shows something (a reattach) still goes dirty, since appending it
          // would repeat that content; so does a large one, the boot flood
          // retention exists to keep out of the renderer.
          if (firstReplayOnEmptyScreen && recoveredBytes < ATTACH_SNAPSHOT_MIN_BYTES) {
            resetStaleReplayModes(recoveredBytes, (data) => writeTerminalOutput(terminal, data, {
              foreground: isVisibleRef.current,
              retainWhenHidden: hiddenRetentionActive(),
            }));
            return;
          }
          if (recoveredBytes > 0) markTerminalDirty(terminal);
          return;
        }
        // Parity flush — see the scrollback-branch onFlushComplete above.
        flushTerminalOutput(terminal);
        resetStaleReplayModes(recoveredBytes);
      });
    }

    // Resize PTY on initial fit — only when that fit ran. Unfitted, xterm still
    // holds its 80x24 default, which would shrink a background pane's PTY to
    // a size nothing displays; the first fit after reveal sends the real one.
    // A fresh mount sends once its first-resize gate opens, refitted with the
    // cell it will keep, and unconditionally: fits before it recorded sizes
    // they never sent (sendResize).
    if (firstResizeGate) {
      void firstResizeGate.opened.then((outcome) => {
        if (outcome === 'disposed' || terminalRef.current !== terminal || ptyIdRef.current !== ptyId) return;
        revealTiming(ptyId, 'first-resize-gate', `open=${outcome}`);
        forceCharSizeMeasure(terminal);
        const held = heldResizeRef.current;
        heldResizeRef.current = null;
        // A reveal still catching up on held output fits at its end: a fit
        // now would re-wrap the grid under bytes written for the old width.
        const dims = revealCatchupRef.current ? null : proposedSafeDimensions(fitAddon, container);
        if (!dims) {
          // Hidden or mid-layout now (or the catch-up above): fits while the
          // gate was closed recorded sizes they never sent, so let the next
          // fit send. A reattach's held stored-size send goes now: it is what
          // unmutes the session (#1847).
          lastSentCols = 0;
          lastSentRows = 0;
          if (held && held.ptyId === ptyId) void sendResize(held.ptyId, held.cols, held.rows);
          return;
        }
        // Usually the last fit already landed here (the WebGL upgrade's refit).
        if (dims.cols !== terminal.cols || dims.rows !== terminal.rows) fitAddon.fit();
        const { cols: gateCols, rows: gateRows } = terminal;
        if (gateCols > 0 && gateRows > 0) {
          lastSentCols = gateCols;
          lastSentRows = gateRows;
          void sendResize(ptyId, gateCols, gateRows);
        }
      });
    } else {
      const { cols, rows } = terminal;
      if (initialFitRan && cols > 0 && rows > 0) {
        lastSentCols = cols;
        lastSentRows = rows;
        sendResize(ptyId, cols, rows);
      }
    }

    // Terminal registry registration is now per-branch above:
    //   - scrollback branch: after restore completes (Race B guard)
    //   - fresh/adopted branch: immediately after connectPty()

    terminalRef.current = terminal;
    // #1256: publish identity as state so snapshot consumers re-render onto
    // the real instance (fresh or adopted — both swap identity here).
    setTerminalInstance(terminal);
    fitAddonRef.current = fitAddon;
    searchAddonRef.current = searchAddon;

    // Labs wongtty switch: the rest of an engine swap (R7). A visible pane
    // repaints the session from the daemon now (pty.resync over the live pipe,
    // no reattach), over the cold frame painted above; a hidden one is marked
    // dirty, so its reveal or an agent's read repaints it.
    if (carry) {
      const swap = carry;
      const logSwap = (mechanism: string) => console.log(`[wmux:engine-swap] ptyId=${ptyId} from=${swap.from} to=${swap.to} mechanism=${mechanism} ms=${(performance.now() - swap.at).toFixed(0)} buffer=${swap.bufferType}`);
      fireFirstData();
      if (swap.focused) terminal.focus();
      if (swap.transplant) {
        logSwap('transplant');
      } else {
        // In effect at once for the keys typed during the repaint; the
        // repaint's RIS clears them and swapFinish writes them again.
        if (swap.kittyFlags > 0) terminal.write(kittySetFlags(swap.kittyFlags));
        swapFinishRef.current = { terminal, fromBottom: swap.fromBottom, kittyFlags: swap.kittyFlags, restoreBookmarks: swap.restoreBookmarks, fallback: swap.fallback };
        // A recent degrade must not leave the new terminal without a repaint.
        resyncRef.current.degradedUntil = 0;
        if (isVisibleRef.current) {
          swapRepaintPendingRef.current = true;
          // Dirty until the repaint lands: one that fails leaves the pane for
          // the next reveal or agent read to repaint, as a reveal's does.
          markTerminalDirty(terminal);
          void startResync('engine-swap').then(() => {
            if (terminalRef.current !== terminal) return;
            swapRepaintPendingRef.current = false;
            logSwap(resyncRef.current.lastMechanism || 'snapshot');
            updateEnginePending();
          });
        } else {
          markTerminalDirty(terminal);
          logSwap('dirty-deferred');
        }
      }
    }
    updateEnginePending();
    // The swap's copies of the old screen are written (transplant) or handed
    // to swapFinishRef (fallback) by now. Closures this mount keeps for its
    // whole life share this scope, so a carry still holding them kept every
    // swapped pane's old screen in memory for as long as the pane lived.
    if (carry) { carry.fallback = null; carry.transplant = null; }

    // Phase 3 hydrate-before-read: MCP buffer reads (pane.search /
    // input.readScreen) must not scan a stale hidden pane. Dirty → full
    // daemon resync; otherwise hand over any retained backlog. The trailing
    // empty write is a parse barrier — its callback runs only after xterm
    // has parsed everything handed above, so the caller reads a settled
    // buffer. The barrier is BOUNDED: a pane whose xterm write buffer has
    // wedged (a handler that threw mid-drain strands every queued callback)
    // would otherwise never call back, and the read would burn its whole RPC
    // deadline and return nothing. See parseBarrier.ts.
    const hydrateForRead = async (): Promise<boolean> => {
      if (terminalRef.current !== terminal) return false;
      // Cold-park reveal: a painted cold frame is minutes old. Let the daemon
      // replay replace it before the buffer is read (bounded: a lost flush
      // marker reads the frame, as before).
      const swapDeadline = performance.now() + COLD_FRAME_READ_WAIT_MS;
      while (warmSwap.phase !== 'idle' && terminalRef.current === terminal && performance.now() < swapDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      if (terminalRef.current !== terminal) return false;
      if (isTerminalDirty(terminal)) {
        await startResync('hydrate-read');
      } else {
        flushTerminalOutput(terminal);
      }
      const parsed = await awaitParseBarrier(terminal);
      if (!parsed) {
        console.warn(
          `[useTerminal] parse barrier timed out ptyId=${ptyIdRef.current} — reading a possibly unsettled buffer (xterm write buffer may be wedged)`,
        );
      }
      return parsed && terminalRef.current === terminal && warmSwap.phase === 'idle' && !isTerminalDirty(terminal);
    };
    if (ptyId) hydrateRegistry.set(ptyId, hydrateForRead);

    // #1437: teach the Shift override when the foreground app owns the mouse.
    // Claude Code emits `?1000h`/`?1006h` around its input box, so a plain
    // left-drag there is delivered to the agent and xterm never starts a
    // selection — the pane looks like it simply cannot be copied from. The
    // decision (real drag attempt? rate-limited?) is the pure
    // `createMouseOwnedHint`; this only wires events and reads the live mode.
    // Nothing is preventDefault'ed or swallowed: the app keeps every event it
    // owns, we just say why the highlight did not appear.
    // Which modifier escapes is platform-dependent — see the toast helper.
    const forcesSelectionOnThisPlatform = window.electronAPI?.platform === 'darwin'
      ? (e: { altKey?: boolean }) => e.altKey === true
      : (e: { shiftKey: boolean }) => e.shiftKey;
    const mouseOwnedHint = createMouseOwnedHint({
      forcesSelection: forcesSelectionOnThisPlatform,
      isMouseOwned: () => {
        const mode = (terminal as unknown as { modes?: { mouseTrackingMode?: string } })
          .modes?.mouseTrackingMode ?? 'none';
        // #1947: with plain-drag select on, a plain drag selects, so there is
        // nothing to teach (and on macOS Shift+drag is the way to the app).
        // Nor in an agent that selects on a drag itself.
        return !paneAgentSelectsOnDrag()
          && mouseOwnedHintApplies(mode, useStore.getState().plainDragSelectEnabled);
      },
      show: showMouseOwnedHintToast,
    });
    const onHintMouseDown = (e: MouseEvent) => mouseOwnedHint.onMouseDown(e);
    // move/up on the document, not the container: a drag that leaves the pane
    // (the common gesture when grabbing a whole line) must still count, and its
    // mouseup lands wherever the pointer ended.
    const onHintMouseMove = (e: MouseEvent) => mouseOwnedHint.onMouseMove(e);
    const onHintMouseUp = () => mouseOwnedHint.onMouseUp();
    container.addEventListener('mousedown', onHintMouseDown);
    document.addEventListener('mousemove', onHintMouseMove);
    document.addEventListener('mouseup', onHintMouseUp);

    // ResizeObserver for auto-fit — preserves user scroll position across resize.
    // IMPORTANT: skip when the container has zero dimensions (display:none workspace).
    // Fitting a hidden terminal produces 0 cols/rows, which corrupts the PTY buffer
    // and manifests as "infinite content duplication" when switching back to it.
    // The scheduler debounces ticks and, while an animated layout change (the
    // sidebar toggle) holds fits, defers them to one fit on release — never a
    // PTY resize per animation frame.
    const resizeScheduler = createFitScheduler({
      debounceMs: 100,
      fitNextFrame: () => {
        if (pendingFitRaf !== null) cancelAnimationFrame(pendingFitRaf);
        pendingFitRaf = requestAnimationFrame(() => {
          pendingFitRaf = null;
          runFit();
        });
      },
    });
    // An adoption's first fit waits for two things. The layout: a new
    // container is observed afresh, so it gets a callback even when its size
    // equals the old one's, and by the time the frame delivers it the Group has
    // applied the new panel set's layout (measured on Windows: the first
    // callback carried the size the pane keeps after a split under, a close
    // and a split right, where a fit at mount had read a column short). And the
    // renderer: the park dropped WebGL, and the reveal effect rebuilds it on
    // webglUpgradeQueue with the pane hidden meanwhile, so a fit before that
    // measures the DOM renderer's cell (the condition the first-resize gate
    // waits on for a fresh mount). Whichever comes second fits, once. The hold
    // stays until a fit actually runs: a callback on a box with no size (a
    // hidden workspace, a window that is not painting) or under #1255's floor
    // is not the laid-out size, and the next one is. Should a callback ever
    // carry a size the layout then changes, that change is an ordinary resize
    // through the scheduler. During an animated layout change the fit goes to
    // the scheduler, like any other.
    let adoptLaidOut = false;
    // Latched when the upgrade job has settled (built, skipped or failed): a
    // grant freed later must not make the first fit wait again.
    let adoptRendererSettled = false;
    // The renderer wait is bounded, like the first-resize gate's for a fresh
    // mount (the pane stays hidden for the same WEBGL_UPGRADE_HIDE_MAX_MS, so
    // the wait shows nothing). Every exit of the upgrade settles it, so the
    // bound is not expected to fire. If it does, the pane fits with the cell it
    // has rather than ignore every resize, and the upgrade's own refit, if one
    // ever comes, corrects the column. Armed once the layout is in, at most
    // once per mount.
    let adoptRendererBound: ReturnType<typeof setTimeout> | null = null;
    let adoptRendererBoundArmed = false;
    const clearAdoptRendererBound = () => {
      if (adoptRendererBound !== null) { clearTimeout(adoptRendererBound); adoptRendererBound = null; }
    };
    adoptSettleRef.current = (rendererSettled = false) => {
      if (terminalRef.current !== terminal) return;
      if (rendererSettled) {
        adoptRendererSettled = true;
        clearAdoptRendererBound();
      }
      if (!adoptFitPendingRef.current || !adoptLaidOut) return;
      if (!adoptRendererSettled && webglUpgradePending()) {
        if (!adoptRendererBoundArmed) {
          adoptRendererBoundArmed = true;
          adoptRendererBound = setTimeout(() => {
            adoptRendererBound = null;
            if (!adoptFitPendingRef.current || terminalRef.current !== terminal) return;
            console.warn(`[wmux:pane-adopt] ptyId=${ptyId} first fit: renderer not settled after ${WEBGL_UPGRADE_HIDE_MAX_MS}ms, fitting with the current cell`);
            adoptSettleRef.current?.(true);
          }, WEBGL_UPGRADE_HIDE_MAX_MS);
        }
        return;
      }
      // An animated layout change: the scheduler holds the fit as debt and
      // runs it on release, which comes back here through runFit.
      if (fitsHeld()) {
        resizeScheduler.onResize();
        return;
      }
      if (runFit(true)) {
        adoptFitPendingRef.current = false;
        clearAdoptRendererBound();
      }
    };
    const resizeObserver = new ResizeObserver(() => {
      if (adoptFitPendingRef.current && terminalRef.current === terminal) {
        adoptLaidOut = true;
        adoptSettleRef.current?.();
        return;
      }
      resizeScheduler.onResize();
    });
    resizeObserver.observe(container);

    return () => {
      // #1002: can this terminal be handed to the next mount instead of being
      // disposed? Only when every source of truth for this pane has settled on
      // it. Each rung below is a state where the adopting mount — which skips
      // the restore AND the reconnect — would inherit a screen that nothing is
      // coming to repair, which is strictly worse than the replay this fix
      // removes. Refusing just falls back to the old behaviour.
      //
      // A ladder rather than one `&&` chain because the REASON is the useful
      // part: adoption can only be validated on the platform that reproduces
      // the bug, and "the split still replays" is indistinguishable from "a
      // guard refused" without knowing which one fired.
      const parkElement = terminal.element ?? null;
      // Labs wongtty switch: paneEngine changed (the layout effect said so)
      // and this pane stays mounted: the terminal is replaced, not parked,
      // and what the replacement needs is carried over (R7). An unmount in
      // the same commit is a plain teardown.
      const swap = mountedRef.current ? swapPendingRef.current : null;
      const parkRefusal =
        parkElement === null ? 'no-element'
        : swap ? 'engine-swap'
        // Mid-resync or dirty: exactly the pane that NEEDS the replay.
        : resyncRef.current.pending ? 'resync-pending'
        : isTerminalDirty(terminal) ? 'dirty'
        // Restore still in flight: its callbacks bail on the null terminalRef
        // we are about to write, dropping the .txt content and the pendingData
        // behind it, and the adopting mount would not redo either.
        : !restoreSettled ? 'restore-unsettled'
        // A .txt cache is on screen awaiting the daemon's verdict. The
        // late-connect listener that clears it before the ring replay lands
        // dies with this mount, so an adopted pane would compose the replay on
        // top of the cache — the corruption A6 exists to prevent.
        : didRestoreTxt ? 'txt-awaiting-verdict'
        // A reconnect is still retrying. It aborts the moment terminalRef goes
        // null (reconnectPtyWithRetry's isCurrent guard), and the adopting
        // mount skips its own active-at-mount attempt, so the pane would end up
        // with no session pipe at all.
        : reconnectInFlightRef.current ? 'reconnect-in-flight'
        // The last reconnect gave up without a session pipe (rate limited, WSL
        // recovery pending). An adopting mount skips its reconnect and loses
        // the Retry banner, so it would be stuck unattached; dispose instead
        // and let the fresh mount reattach.
        : reconnectPendingRef.current ? 'reconnect-pending'
        // The mount's own attach is still waiting on its first-resize gate.
        // It dies with this run, and the adopting mount skips active-at-mount,
        // so the pane would end up with no session pipe: dispose instead and
        // let the fresh mount attach.
        : firstResizeGate && !firstResizeGate.isOpen ? 'first-resize-pending'
        // Two live instances on one ptyId (the fast unmount→remount ordering
        // the WebGL pool note describes): if the registry no longer points at
        // us, a later mount already owns this pane and ours is the stale copy.
        : terminalRegistry.get(ptyId) !== terminal ? 'not-registry-owner'
        : null;
      const canPark = parkRefusal === null;
      // Mirrored into the main log by the webContents console-message relay,
      // so a dogfood pass on another machine can read the decision instead of
      // inferring it from what the screen did.
      console.log(`[wmux:pane-adopt] ptyId=${ptyId} teardown=${canPark ? 'parked' : `disposed reason=${parkRefusal}`}`);
      if (swap) {
        // This terminal came from a swap whose repaint has not landed yet (a
        // hidden pane not shown since, or a resync still in flight): it holds
        // none of the content, so what that swap carried is carried on.
        const unrepainted = takeSwapFinish(terminal);
        let fromBottom = 0;
        let bufferType = 'normal';
        try {
          const buffer = terminal.buffer.active;
          fromBottom = Math.max(0, buffer.baseY - buffer.viewportY);
          bufferType = buffer.type;
        } catch { /* half torn down: the defaults */ }
        let restoreBookmarks: ((target: Terminal) => void) | null = null;
        if (unrepainted) {
          fromBottom = unrepainted.fromBottom;
          restoreBookmarks = unrepainted.restoreBookmarks;
        } else {
          try { restoreBookmarks = keepBookmarksAcrossRepaint(terminal, ptyId, useStore); } catch { /* a bookmark carry never stops the swap */ }
        }
        const active = document.activeElement;
        const transplant = transplantRef.current?.ptyId === ptyId ? transplantRef.current : null;
        transplantRef.current = null;
        // Daemon mode: the content as this terminal shows it, in case the new
        // terminal's repaint from the daemon fails (SwapCarry.fallback).
        const fallback = unrepainted ? unrepainted.fallback
          : !transplant && isDaemonModeActive() ? serializeForTransplant(terminal, useStore.getState().scrollbackLines)
          : null;
        swapCarryRef.current = {
          ptyId, from: swap.from, to: swap.to, at: swap.at,
          cols: terminal.cols, rows: terminal.rows, fromBottom,
          focused: !!active && !!parkElement?.contains(active),
          keyboard: keyboardRef.current,
          kittyFlags: unrepainted ? unrepainted.kittyFlags : xtermKittyFlags(terminal) ?? 0,
          bufferType, restoreBookmarks, transplant, fallback,
        };
      }
      // An unmount or a remount on another session drops what a swap still
      // owed this terminal (its fallback is held only for it).
      if (swapFinishRef.current?.terminal === terminal) swapFinishRef.current = null;
      // A local swap waiting on this terminal's `.txt` restore sees the
      // terminal gone and stops.
      settleRestore();
      instanceEngineRef.current = null;
      delete container.dataset.terminalEngine;

      resizeScheduler.dispose();
      if (pendingFitRaf !== null) cancelAnimationFrame(pendingFitRaf);
      runFitRef.current = null;
      resetSentRef.current = null;
      if (isMac) { container.removeEventListener('paste', blockNativePaste, true); }
      detachAltClickGuard();
      detachPlainDragSelect();
      detachWheelSelectionHint();
      detachAltScreenWheel();
      detachScrollbarVisibility();
      terminal.textarea?.removeEventListener('focus', onTextareaFocus);
      terminal.textarea?.removeEventListener('keydown', onWatchdogKeyDown);
      terminal.element?.removeEventListener('contextmenu', onTerminalContextMenu);
      glyphRepaint.dispose();
      glyphRepaintRef.current = null;
      unregisterAtlasGuard();
      unfollowScreenReader();
      imeResidueGuard?.dispose();
      imeStormGuard.dispose();
      compositionCommitGate.dispose();
      imeAnchor.dispose();
      deadInputWatchdog.dispose();
      autoCopy.dispose();
      selectionDisposable.dispose();
      charSizeDisposable?.dispose();
      document.fonts.removeEventListener('loadingdone', onFontsLoadingDone);
      firstResizeGate?.dispose();
      if (resizeGateRef.current === firstResizeGate) resizeGateRef.current = null;
      hardWrappedLinkDisposable.dispose();
      pathLinkDisposable.dispose();
      osc52Disposable.dispose();
      // #582: dispose the xterm→PTY input listener BEFORE the deferred-
      // dispose block below. While terminal.dispose() waits for an active
      // drag to release, xterm's document-level mousemove/mouseup handlers
      // (active in DECSET mouse modes, e.g. tmux/vim) can still synthesize
      // mouse reports that flow through onData → pty.write into a PTY whose
      // other listeners are already torn down. Dropping this disposable here
      // stops stray input during the defer window.
      onDataDisposable.dispose();
      userInput.dispose();
      container.removeEventListener('mousedown', onHintMouseDown);
      document.removeEventListener('mousemove', onHintMouseMove);
      document.removeEventListener('mouseup', onHintMouseUp);
      cancelOrderedFit?.();
      resizeObserver.disconnect();
      clearAdoptRendererBound();
      // #929: cancel any pending resting-cursor show before dispose — a late
      // inject into a disposed xterm is the #582 class of bug.
      restingCursor.dispose();
      if (routeLiveRef.current === routePtyData) routeLiveRef.current = null;
      takeUnfinishedRef.current = null;
      removeDataListener?.();
      settleOutput(ptyId);
      removeExitListener?.();
      removeDaemonConnectedForRestore?.();
      removeFlushListener?.();
      terminalRegistry.delete(ptyId);
      // Release our pool slot (disposes the addon if we held a context) so the
      // budget frees for other terminals. The backstop teardown covers the
      // unlikely case of an addon created outside a pool grant (e.g. the
      // fonts.ready atlas rebuild firing during teardown) — it must loseContext
      // too, not just dispose, or unmount churn leaks zombie contexts (#191 / #197).
      webglContextPool.release(webglTokenRef.current);
      if (webglAddonRef.current) {
        // Pass the terminal so a skipped renderer-restore is repaired even
        // here: terminal.dispose() below can be DEFERRED by an active drag
        // (#582), and a rendererless terminal living through that window
        // throws on every render tick.
        teardownWebglAddon(webglAddonRef.current, terminal);
        webglAddonRef.current = null;
      }
      loadWebglRef.current = null;
      disposeWebglRef.current = null;
      // Phase 3: silence any in-flight resync (its buffered bytes die with
      // the terminal) and drop this mount's hydrate entry — a remount on the
      // same ptyId registers its own. Pass the effect's captured ptyId, not
      // the ref (which may already point at the swapped-in pane).
      // An engine swap keeps a resync in flight: its held bytes are engine-
      // neutral and the new terminal's flush listener settles it.
      if (!swap) cancelResync(ptyId);
      if (ptyId && hydrateRegistry.get(ptyId) === hydrateForRead) {
        hydrateRegistry.delete(ptyId);
      }
      // Cold-park reveal: keep the screen this pane showed, for the next fresh
      // mount on this ptyId (coldFrame.ts). Captured in disposeTerminal, so
      // at final disposal only (an adopted terminal keeps its screen) and
      // before terminal.dispose(). Not for a stale duplicate instance (a
      // later mount owns the pane) or a viewer pane.
      const captureFrame = isDaemonModeActive() && !fixedGeometryRef.current && parkRefusal !== 'not-registry-owner';
      // A swap still open would leave an adopting mount (which has its own,
      // idle swap) holding a DEC 2026 frame until xterm's timeout; close it.
      writeSwapBytes(warmSwap.close());
      warmSwap.cancel();
      deferredColdFrameResize?.dispose();
      deferredColdFrame = null;
      coldFrameRevealRef.current = null;
      revealTimingT0.delete(ptyId);
      // Drop any output still queued in the shared scheduler — the terminal
      // is being disposed, parsing the backlog would be wasted work and a
      // post-dispose drain write would throw. A PARKED terminal keeps its
      // queue: it is the same instance the next mount will drain, and there is
      // no resync behind it to replace what we would discard here (#1002).
      // #582: defer terminal.dispose() if a mouse drag is active on any
      // terminal. xterm nullifies _renderService before removing its
      // document-level mouseup/mousemove listeners — a mouseup landing on the
      // half-torn-down instance throws an uncaught TypeError from
      // getMouseReportCoords. All PTY listeners above are already torn down
      // (including onData, so no stray input flows during the wait), so
      // deferring only the internal dispose is safe. See disposeWhenDragEnds
      // for the wait/force policy.
      const disposeTerminal = () => {
        // A terminal disposed mid-parse never delivers its write callback.
        // Invalidate this terminal's mute only at FINAL disposal, not when it
        // is parked for adoption: its xterm write buffer survives the mount.
        disposeTerminalReplayMute(terminal);
        if (captureFrame) captureColdFrame(ptyId, terminal);
        discardTerminalOutput(terminal);
        disposeWhenDragEnds(() => terminal.dispose());
      };
      // The `parkElement` re-test is for the type checker: the ladder above
      // already refuses with 'no-element' when it is null.
      if (canPark && parkElement) {
        // The addons above outlive terminal.dispose() only because it disposes
        // them; a parked terminal never reaches that call, and the adopting
        // mount loads its own fit/search/links addons. Release ours here or the
        // instance accumulates one set per restructure.
        fitAddon.dispose();
        searchAddon.dispose();
        webLinksAddon.dispose();
        // parkTerminal owns the dispose from here: it runs it if no mount
        // claims the terminal before this task ends, which is every case except
        // a tree restructure — a closed pane still disposes, one task later
        // than it used to.
        parkTerminal(ptyId, terminal, parkElement, disposeTerminal);
      } else {
        disposeTerminal();
      }
      unsubscribeKeyboardLiveness();
      terminal.textarea?.removeEventListener('blur', clearUnpairedReleases);
      terminalRef.current = null;
      // #1256: clear the published instance too. On a ptyId re-run the next
      // effect publishes the new instance; on a true unmount React ignores
      // the set. Either way consumers never keep a disposed terminal.
      setTerminalInstance(null);
      fitAddonRef.current = null;
      searchAddonRef.current = null;
    };
  }, [ptyId, containerRef, paneEngine]);

  // Fix D (2026-05-30 blank-terminal-on-restore): own the daemon session
  // (re)attach here instead of as a one-shot `if (daemonModeAtMount)` gate
  // inside the mount effect. When wmux spawns a fresh daemon, its connect
  // signal can land AFTER this terminal mounts — the renderer reconciles and
  // opens the pane gate before main finishes bootstrapping a cold daemon that
  // is recovering a large session set. The mount-time snapshot was then false,
  // so the pane kept a valid ptyId but never called pty.reconnect: the daemon
  // never attached a SessionPipe, no RingBuffer replay arrived, and the
  // terminal sat blank (the exact dogfood symptom — 20 live sessions, zero
  // daemon-side attachSession). This effect reattaches when daemon mode is
  // active at mount OR when `daemon:connected` fires later (also self-heals a
  // mid-session daemon respawn). The mount effect has already wired
  // pty.onData/onExit/onFlushComplete by the time this runs, so replay lands on
  // registered listeners (the Fix 0 invariant). The effect re-runs (and its
  // local in-flight guard resets) when ptyId changes.
  useEffect(() => {
    const id = ptyId;
    if (!id) return;
    // In-flight guard local to THIS ptyId: collapse a near-simultaneous
    // active-at-mount + daemon:connected into a single reconnect so the daemon
    // RingBuffer replay isn't doubled (scrollback duplication). It is NOT a
    // permanent latch — once an attempt settles, a later connect/respawn
    // reattaches again. Lives in the effect-run closure so it resets per ptyId.
    let inFlight = false;
    reconnectInFlightRef.current = false;
    reconnectPendingRef.current = false;
    deferredAttachRef.current = false;
    // A rate-limited (or, #2398, an exhausted) give-up keeps the session but no
    // daemon:connected is coming (the daemon never disconnected), so try again
    // on a slow timer until it attaches or this effect is torn down.
    let slowRetry: ReturnType<typeof setTimeout> | null = null;
    // #2398 — the attempt in flight, and how a settle records a session left
    // suspended while hidden (deferred): the first show promotes it, as does
    // a raw write (through the registry); never the slow retry below, which
    // is a back-off.
    let current: Promise<void> | undefined;
    // §6-4 option B: a deferred session that would resume an exact Claude
    // Code or Codex conversation is promoted at boot, hidden or not, when
    // resume-on-start is on (resumesOnStart, as a dead pane's create).
    let resumeAtBoot = false;
    // A WSL recovery that failed and waits for the user's Retry (the banner):
    // nothing runs there, and only that Retry starts it.
    let awaitingRetry = false;
    // A stop key's attempt answers only the key: it never applies the pane's
    // own rules. The pane's own triggers (a retry timer, a daemon reconnect,
    // a restart) that arrive while it is in flight are folded into it, so
    // its settle owes them those rules (resume on start included).
    let stopKeyInFlight = false;
    let paneOwed = false;
    // The last of those triggers: a stop key's attempt is join-only, so one
    // that left the session suspended did not do what the pane's own attempt
    // does for an exec or supervised unit (start it), and it runs after.
    let owedReason = '';
    // What the stop key's own attempt found: suspended, or a recovery waiting
    // for its Retry. Read before anything its settle starts can attach.
    let stopKeyFoundNotRunning = false;
    // Whether the last attempt to settle started the session (it promoted a
    // suspended one): nothing ran there before it, so a stop key that joined
    // it has nothing to stop.
    let lastAttemptStarted = false;
    // Torn down (unmount, or a new ptyId): an attempt or a queued retry of
    // this run must no longer touch the pane's shared refs, which belong to
    // the next run now.
    let disposed = false;
    // Attempts started by this run: a deferred at-mount attach checks it.
    let attachAttempts = 0;
    const noteDeferred = (deferred: boolean, resume?: ResumeHint, armResume = true) => {
      deferredAttachRef.current = deferred;
      // No session pipe either: refuses the park, like a pending reattach.
      if (deferred) reconnectPendingRef.current = true;
      resumeAtBoot = armResume && deferred && resumesOnStart(resume, resumeOnStartFor(useStore.getState(), { ptyId: id }).enabled);
    };
    const reattach = (reason: string): Promise<void> | undefined => {
      // #2398 — a raw write must not settle on an attempt that leaves the
      // session suspended: wait it out, then promote if it did. A stop key
      // only waits it out: it never promotes.
      if (disposed) return undefined;
      // The mount's own attach waits for its first-resize gate, so the daemon
      // serves the replay at the size the pane keeps, not the fallback font's
      // (firstResizeGate.ts). Any attach that ran meanwhile covers it: a second
      // one would replay the ring again and tear down the new pipe. A gate
      // disposed by a remount of the same pane still lets it through.
      const atMountGate = reason === 'active-at-mount' ? resizeGateRef.current : null;
      if (atMountGate && !atMountGate.isOpen) {
        const attemptsBefore = attachAttempts;
        return atMountGate.opened.then(() => (attachAttempts === attemptsBefore ? reattach(reason) : undefined));
      }
      if (inFlight) {
        if (reason === 'stop-key') return current;
        // The user's Retry (or Start fresh, which promoted first) is never
        // dropped: an attempt that began before it can only answer the state
        // it began in. It runs after that attempt only while still owed: the
        // pane still has no session pipe (a recovery failure, a give-up, a
        // suspended session). One that attached is not reconnected again,
        // which would replay its scrollback twice and tear down the new pipe.
        if (reason === 'manual-retry') return current?.then(() => (reconnectPendingRef.current ? reattach(reason) : undefined));
        if (reason === 'raw-write') return current?.then(() => (deferredAttachRef.current ? reattach(reason) : undefined));
        if (stopKeyInFlight) { paneOwed = true; owedReason = reason; }
        return undefined;
      }
      current = attach(reason);
      return current;
    };
    const attach = (reason: string) => {
      // #2398 — a stop key (ctrl+c, escape) is never what starts a session:
      // it attaches without promoting, shown pane or not, arms no resume on
      // start, and leaves the pane's own retry schedule as it was.
      attachAttempts++;
      const stopKey = reason === 'stop-key';
      stopKeyInFlight = stopKey;
      if (stopKey) stopKeyFoundNotRunning = false;
      lastAttemptStarted = false;
      inFlight = true;
      reconnectInFlightRef.current = true;
      if (!stopKey && slowRetry !== null) { clearTimeout(slowRetry); slowRetry = null; }
      // #2398 — promote only a pane on screen, for a raw write to it, or for
      // its agent's resume on start; never for a stop key.
      const promote = !stopKey && (promoteRef.current || reason === 'raw-write' || reason === 'resume-on-start');
      console.log(`[useTerminal] daemon reattach ptyId=${id} (${reason}${promote ? '' : ', hidden'})`);
      revealTiming(id, 'reattach-start', `reason=${reason}`);
      return reconnectPtyWithRetry(id, () => !disposed && ptyIdRef.current === id && terminalRef.current !== null, (message, info) => {
        // A non-null message means the attempt settled WITHOUT a session pipe
        // (rate limited, WSL recovery pending); null means it attached —
        // unless it is waiting on the reconcile (#2398), which shows no banner.
        reconnectPendingRef.current = message !== null || info?.awaitingReconcile === true;
        awaitingRetry = message !== null && !info?.rateLimited && !info?.unconfirmed;
        noteDeferred(info?.deferred === true, info?.resume, !stopKey || paneOwed);
        lastAttemptStarted = info?.promoted === true;
        if (stopKey) stopKeyFoundNotRunning = info?.deferred === true || awaitingRetry || lastAttemptStarted;
        if ((info?.rateLimited || info?.unconfirmed || info?.awaitingReconcile) && slowRetry === null) {
          slowRetry = setTimeout(() => { slowRetry = null; void reattach('rate-limit-retry'); }, 8000 + Math.random() * 4000);
        }
        onRecoveryErrorRef.current?.(message, info);
      }, promote, stopKey)
        .then((stored) => {
          revealTiming(id, 'reattach-resolved');
          // #882 — the daemon starts every managed session at `viewerVisible:
          // true` and resets to true on detach, so a reattach that lands while
          // this pane is hidden (background workspace, minimized window) leaves
          // the daemon believing the desk owns the size, and the phone keeps
          // getting 409 with nothing to correct it: this pane's visibility is
          // not going to change just because the daemon respawned. Replay the
          // last reported value so a reattach cannot silently revert it.
          if (ptyIdRef.current !== id) return;
          reportViewerVisibility(id, viewerVisibleRef.current);
          // #1255: re-assert DOM-derived geometry after a reconnect — the
          // daemon session was recreated at its default/clamped size; the
          // renderer's dedup cache may already "match" that stale value, so
          // the resize goes out unconditionally via sendResize (no dedup).
          const dims = proposedSafeDimensions(fitAddonRef.current, containerRef.current);
          if (dims) {
            noteHeldStoredSize(id, stored); // the reveal hold's fallback (#1847)
            sendResize(id, dims.cols, dims.rows);
            return;
          }
          // #1847: a hidden pane cannot measure itself, so it takes the
          // session's stored size instead. Resizing xterm to it means output
          // parsed while hidden (or flushed on reveal, before the reveal fit)
          // wraps at the width the program drew for. Sending the same size
          // back is not a SIGWINCH (the daemon skips unchanged geometry), but
          // it is the desk's first resize, which unmutes a recovered session:
          // without it that session's output stays out of the ring until the
          // pane is shown, and anything past the held-output cap is lost.
          const container = containerRef.current;
          const term = terminalRef.current;
          if (!stored || !term || fixedGeometryRef.current) return;
          if (container && container.offsetWidth > 0 && container.offsetHeight > 0) return;
          if (isSafeGeometry(stored.cols, stored.rows) && (term.cols !== stored.cols || term.rows !== stored.rows)) {
            term.resize(stored.cols, stored.rows);
          }
          sendResize(id, stored.cols, stored.rows, true);
        })
        // #2398 — shown while a hidden attempt was in flight (its first show
        // found nothing to promote yet), or left suspended with a conversation
        // to resume on start: promote now. After a stop key's attempt too: a
        // pane shown now never stays suspended (its first-show rule, not the
        // key's), while a hidden one is promoted only for a resume on start
        // its own folded-in trigger armed.
        .finally(() => {
          const owed = stopKey && paneOwed && deferredAttachRef.current ? owedReason : '';
          stopKeyInFlight = false;
          paneOwed = false;
          if (disposed) { inFlight = false; return; }
          inFlight = false; reconnectInFlightRef.current = false;
          // Unless the settle promotes it anyway (shown, or resume on start).
          if (owed && ptyIdRef.current === id && !promoteRef.current && !resumeAtBoot) { void reattach(owed); return; }
          promoteIfDue();
        });
    };
    const promoteIfDue = () => {
      if (!deferredAttachRef.current || ptyIdRef.current !== id) return;
      if (promoteRef.current) void reattach('first-show');
      else if (resumeAtBoot) {
        resumeAtBoot = false;
        void reattach('resume-on-start');
      }
    };
    // A stop key: false when nothing runs in the session (see attachForWrite).
    // Answered from the key's own attempt: a pane shown meanwhile may promote
    // the session at its settle, and the key must not land in that new shell.
    const stopKeyAttach = async (): Promise<boolean> => {
      if (deferredAttachRef.current || awaitingRetry) return false;
      const joined = inFlight;
      await reattach('stop-key');
      // A joined attempt is the pane's own: it may have started the session
      // (a shown pane promoting a suspended one), and the key must not land
      // in the shell or agent that attempt just started.
      if (joined) return !deferredAttachRef.current && !awaitingRetry && !lastAttemptStarted;
      return !stopKeyFoundNotRunning;
    };
    const rawWriteReattach = (promote: boolean) => (promote ? reattach('raw-write') : stopKeyAttach());
    writeAttachRegistry.set(id, rawWriteReattach);
    retryReconnectRef.current = () => reattach('manual-retry');
    firstShowReattachRef.current = () => reattach('first-show');
    // Daemon already connected when we mounted: its daemon:connected fired before
    // the renderer could listen, so we reattach now off the module flag (set by
    // AppLayout's serialized startup before the pane gate opens).
    // #1002: an adopting mount is still attached — its predecessor unmounted
    // microseconds ago and nothing detached the session. Only the fresh-mount
    // case needs the reconnect. Later connect/respawn events below are NOT
    // gated: those are real daemon generations that must reattach.
    if (isDaemonModeActive() && !adoptedAtMountRef.current) reattach('active-at-mount');
    // Every LATER connect/respawn reattaches to the new daemon generation.
    // Codex P2: do NOT gate this on isDaemonModeActive() and do NOT latch it —
    // (a) our listener can run before AppLayout's flips the module flag true, so
    // gating here would drop the only reattach for that generation; (b) a latch
    // would skip every generation after the first (a respawn would leave the
    // pane attached to a dead session). The event itself is the connect signal.
    const off = onDaemonConnected(() => reattach('daemon:connected'));
    // X8 — a supervised restart re-created THIS session under the same id with a
    // fresh PTY. The daemon:connected reattach trigger above does NOT fire (the
    // daemon never disconnected), so PTY_RESTARTED is the dedicated signal:
    //   (1) print an in-pane marker, style-matched to the exit marker (leading
    //       \r\n + bracketed line, no colour), so the user sees visual
    //       continuity (exit line → restart line → fresh output) plus the
    //       Ctrl+C escape-hatch hint (decision ⑨); and
    //   (2) drive the SAME reconnect path the daemon:connected effect uses, so
    //       attach + SessionPipe + pid-map re-anchor all happen.
    // onExit only prints (no "dead" UI state to clear), so a restart needs no
    // extra teardown reversal — just the marker + reattach.
    const offRestarted = ptyRestartedDispatcher.register(id, (payload) => {
      const term = terminalRef.current;
      if (term && ptyIdRef.current === id) {
        const line = payload.exitCode !== null
          ? t('terminal.supervisedRestartExit', { count: payload.restartCount, code: payload.exitCode })
          : t('terminal.supervisedRestart', { count: payload.restartCount });
        term.writeln(`\r\n${line}`);
      }
      reattach('pty:restarted');
    });
    return () => {
      disposed = true;
      retryReconnectRef.current = null;
      firstShowReattachRef.current = null;
      if (writeAttachRegistry.get(id) === rawWriteReattach) writeAttachRegistry.delete(id);
      if (slowRetry !== null) clearTimeout(slowRetry);
      if (off) off();
      offRestarted();
    };
  }, [ptyId]);

  // Main re-flushes this pane on its own when the daemon's session pipe fell
  // behind (main stopped reading it): arm for the replay as for our own
  // resync, so it lands held (DEC 2026) and keeps the scroll position.
  useEffect(() => {
    const id = ptyId;
    if (!id) return;
    const offStarting = ptyResyncStartingDispatcher.register(id, () => {
      if (ptyIdRef.current === id) armResync('session-pipe-behind');
    });
    const offFailed = ptyResyncFailedDispatcher.register(id, (code) => {
      if (ptyIdRef.current === id) failMainResync(id, code);
    });
    return () => {
      offStarting();
      offFailed();
    };
  }, [ptyId, armResync, failMainResync]);

  // #2398 — the first show of a pane whose suspended session was left
  // suspended while hidden promotes it: the reattach effect above is keyed on
  // ptyId, so nothing else re-runs it when the pane comes into view.
  useEffect(() => {
    if (surfaceShown && deferredAttachRef.current) void firstShowReattachRef.current?.();
  }, [surfaceShown]);

  // Apply font/theme changes at runtime without recreating the terminal instance.
  // This preserves the scrollback buffer when the user tweaks visual settings.
  useEffect(() => {
    if (!terminalRef.current) return;
    terminalRef.current.options.fontSize = terminalFontSize;
    terminalRef.current.options.fontFamily = terminalFontFamilyCss(terminalFontFamily);
    terminalRef.current.options.cursorStyle = terminalCursorStyle;
    terminalRef.current.options.theme = xtermTheme;
    terminalRef.current.options.minimumContrastRatio = minimumContrastRatio;
    // Keep the container backdrop in sync with the new theme background (see the
    // create effect). Done before the selection/visibility fit guards so the
    // colour tracks the theme even when a fit is skipped mid-selection.
    if (containerRef.current) {
      containerRef.current.style.backgroundColor = xtermTheme.background ?? '';
    }
    // Selection-preservation guard — see ResizeObserver above.
    if (!claimFit(terminalRef.current, pendingFitRef)) {
      console.debug('[Terminal] font/theme fit deferred — active selection');
      return;
    }
    // Visibility guard — when the workspace tab containing this terminal is
    // hidden (display:none) the container has zero dimensions and fit() will
    // collapse cols to a tiny value. That reflows the in-memory buffer to
    // one or two characters per physical row; the next scrollback dump
    // persists that garbled state to disk and on the next launch the user
    // sees an "empty / column-of-chars" terminal. The other fit() sites in
    // this hook (initial mount, ResizeObserver, fonts.ready, visibility
    // watcher, `fit` callback) already have this guard — font/theme was
    // the last unguarded site.
    const container = containerRef.current;
    if (!container || container.offsetWidth === 0 || container.offsetHeight === 0) {
      console.debug('[Terminal] font/theme fit skipped — container has zero dimensions');
      return;
    }
    // An adoption's first fit runs once its layout and renderer are in, with
    // the font settings in place by then.
    if (holdForAdopt()) return;
    // A reveal's held output is still parsing; the catch-up's end fits.
    if (revealCatchupRef.current) return;
    // #1255: floor gate — a font change re-measures the container; skip
    // sub-floor proposals instead of reflowing the buffer at a broken width.
    if (!proposedSafeDimensions(fitAddonRef.current, container)) {
      console.debug('[Terminal] font/theme fit skipped — sub-floor dimensions');
      return;
    }
    fitAddonRef.current?.fit();
  }, [terminalFontSize, terminalFontFamily, terminalCursorStyle, xtermTheme, minimumContrastRatio, containerRef]);

  // `fixedGeometry`: the owner resized the pane — re-pin the grid and refit
  // the font. Never runs without the option.
  useEffect(() => {
    if (fixedCols === undefined || fixedRows === undefined) return;
    fit();
  }, [fixedCols, fixedRows, fit]);

  // Tell the pool whether this terminal is on screen: a shown terminal can
  // take a hidden one's context. A layout effect: one workspace switch hides
  // some terminals and shows others in the same commit, and every layout
  // effect runs before any passive one, so the reveals below already see the
  // switch's hidden terminals as hidden. A pane under a rail page counts as
  // shown here (deskVisible): it keeps its context through the round trip, so
  // a terminal on the page (Bots, the floating pane) never takes it and the
  // return needs no renderer rebuild.
  useLayoutEffect(() => {
    webglContextPool.setShown(webglTokenRef.current, deskVisible);
  }, [deskVisible]);

  // No cursor blink on a pane nobody sees (a background workspace or tab, or
  // one under a rail page): the blink timer re-renders the cursor row every
  // 600 ms, a frame and a GPU swap each, for nothing. Written on the edge
  // only (and on a new terminal), since any option write makes the renderer
  // re-read its options. An adopted or swapped terminal comes in with the
  // value its last owner left, so this also puts it right.
  useEffect(() => {
    const term = terminalInstance;
    if (!term) return;
    const blink = CURSOR_BLINK && isVisible;
    if (term.options.cursorBlink !== blink) term.options.cursorBlink = blink;
  }, [terminalInstance, isVisible]);

  // A pane that went off screen keeps its queued output unparsed, so that
  // output no longer holds its program back (outputFlow.ts).
  useEffect(() => {
    if (!isVisible && ptyId) settleOutput(ptyId);
  }, [isVisible, ptyId]);

  // Manage WebGL lifecycle based on visibility.
  // Request a WebGL context when visible (GPU-accelerated rendering); a hidden
  // terminal keeps it until the pool evicts it. Also re-fit so a terminal
  // that was initialized while hidden displays at the correct size.
  useEffect(() => {
    const token = webglTokenRef.current;
    if (isVisible) {
      // Reveal catch-up: hand over any output batched while this pane was
      // hidden BEFORE the repaint/fit below — the reveal repaint must paint
      // the pane's current state, not a stale frame with bytes still queued.
      // Phase 3: a DIRTY pane (retained backlog overflowed / replay deferred)
      // has nothing valid to flush — re-synchronize the full screen from the
      // daemon instead. The stale frame stays up until the resync's reset +
      // replay lands (sub-second), which beats parsing a discarded backlog.
      if (ptyIdRef.current) lastShownAt.set(ptyIdRef.current, Date.now());
      // Held output handed over below: the fit waits until it is parsed.
      let catchupTerm: Terminal | null = null;
      if (terminalRef.current) {
        // A pane mounted hidden takes its cold frame now, before a dirty
        // pane's resync starts below; painted after the fit.
        coldFrameRevealRef.current?.arm();
        if (isTerminalDirty(terminalRef.current)) {
          void startResync('dirty-reveal');
        } else {
          // P0-5 mechanism codes: `live` reveals (nothing queued) stay silent
          // to keep the main log usable; anything that had retained backlog
          // logs the catch-up size.
          const queued = getQueuedCharCount(terminalRef.current);
          if (queued > 0) catchupTerm = terminalRef.current;
          // A large backlog is never discarded for a daemon resync here. The
          // resync re-parses the whole ring (up to 8 MB) at the CURRENT width,
          // and history written at another width (a window or font resize)
          // re-wraps wrong — Claude Code's cursor-up redraws then stack into
          // garbled frames. Parsing only the backlog is what the live pane
          // would have done anyway. Above the cap it goes to the budgeted
          // priority drain so it catches up over frames instead of one giant
          // parse, with the old frame up meanwhile; only an overflowed (dirty)
          // backlog still needs the resync above.
          if (queued > REVEAL_FLUSH_MAX_CHARS) {
            console.log(`[wmux:reveal] ptyId=${ptyIdRef.current} mechanism=reveal-budgeted-catchup queuedChars=${queued}`);
            promoteTerminalToPriorityDrain(terminalRef.current);
          } else {
            if (queued > 0) {
              console.log(`[wmux:reveal] ptyId=${ptyIdRef.current} mechanism=retained-catchup queuedChars=${queued}`);
            }
            flushTerminalOutput(terminalRef.current);
          }
        }
      }
      // Ask the shared pool for a context: idempotent if we already hold one
      // (just bumps our LRU rank), granted at once when a slot is free. The
      // pool bounds the live context count below Chromium's cap, so no
      // terminal is ever force-evicted into a blank pane.
      //
      // A grant that would take a SHOWN terminal's context is not asked for:
      // the pane keeps the DOM renderer it was left with, and takes a context
      // on a later reveal once one is free. Taking one on screen swapped
      // renderers under the reader's eyes, and the two lay glyphs out up to a
      // pixel apart. When the budget is full but a HIDDEN terminal holds a
      // context, the pane takes that one through the queued build below (the
      // hidden terminal drops to the DOM renderer, unseen). Without that, the
      // newest workspace stayed on DOM on every reveal once terminals
      // outnumber the budget, while hidden ones kept their contexts.
      //
      // A pane that holds no context yet (a cold-parked workspace remounting,
      // the first reveal after start) does not build one here either: that is
      // the same ~0.5 s of synchronous GPU setup, per pane, before the switch
      // can paint. The switch paints first, and webglUpgradeQueue builds the
      // context right after, one pane per frame. The pane stays hidden until
      // then rather than showing its DOM frame: at a fractional device pixel
      // ratio the DOM renderer keeps fractional cell sizes while WebGL floors
      // them to device pixels, so the swap visibly tightened letter and line
      // spacing on screen, and the refit below re-wrapped the grid.
      if (
        swapWebglOnRevealRef.current &&
        loadWebglRef.current &&
        disposeWebglRef.current &&
        !webglAddonRef.current &&
        !webglContextPool.acquireWouldEvict(token)
      ) {
        swapWebglOnRevealRef.current = false;
        webglContextPool.acquire(token, loadWebglRef.current, disposeWebglRef.current);
      }
      let cancelUpgrade: (() => void) | null = null;
      let upgradeFitRaf: number | null = null;
      let showAfterUpgrade: ((settled?: boolean, refit?: boolean) => void) | null = null;
      let revealHold: object | null = null;
      let paintOnRelease = false;
      // A pane coming back from hidden (or first shown after mounting hidden)
      // fits only once xterm has been told it is on screen: until then its
      // renderer is paused, and a fit leaves the viewport syncing against the
      // old canvas (afterShownToRenderer). One xterm already knows is shown
      // (this effect re-run) has nothing to wait for there.
      let seen = revealShownRef.current;
      let parsed = !catchupTerm;
      const catchup = seen && parsed ? null : {};
      if (catchup) revealCatchupRef.current = catchup;
      let cancelCatchup: (() => void) | null = null;
      let cancelSeen: (() => void) | null = null;
      // The container-resize fit: it caches what it sends and keeps the #1436
      // order on a shrink. The direct fit only before the main effect has run.
      const fitLikeLayout = (): boolean => {
        if (runFitRef.current) return runFitRef.current();
        if (!claimFit(terminalRef.current, pendingFitRef)) return false;
        fit();
        return true;
      };
      if (
        loadWebglRef.current &&
        disposeWebglRef.current &&
        !webglContextPool.acquireWouldEvictShown(token)
      ) {
        if (webglAddonRef.current) {
          webglContextPool.acquire(token, loadWebglRef.current, disposeWebglRef.current);
        } else {
          const el = terminalRef.current?.element;
          // opacity, not visibility: Chromium never focuses an element in a
          // visibility:hidden subtree, so the reveal's term.focus() would miss
          // and keys typed before the upgrade would reach <body> and be lost.
          if (el) el.style.opacity = '0';
          // A window that is not painting (occluded, headless) runs no frame
          // callbacks, so the queued build may never run: show the pane after
          // a bounded wait whatever happens.
          let hideTimer: ReturnType<typeof setTimeout> | null = null;
          // Set when the bounded wait showed the pane before its build ran.
          let shownByTimer = false;
          // Until the build is done no fit runs and no measured size goes out
          // (revealHoldRef): the first reveal of a pane mounted hidden (a
          // background workspace after start) used to send the DOM cell's
          // grid, then the WebGL cell's a frame later. Two sizes, two
          // SIGWINCHes, and a stretch of the ring written at a width the pane
          // never showed. The reveal's own frame below fits nothing meanwhile.
          // A fresh mount's closed first-resize gate already waits for this
          // build, under its own bound: no second hold over it.
          const hold = {};
          if (!resizeGateRef.current || resizeGateRef.current.isOpen) {
            revealHold = hold;
            revealHoldRef.current = hold;
          }
          // `settled`: the upgrade job ran to an end (built, skipped or
          // failed), which is what an adoption's first fit waits for. The
          // bounded wait and the effect's cleanup only show the pane: the
          // renderer is still to come, or another reveal will build it.
          // `refit`: release the hold with the size the pane shows from now
          // on. Not from the cleanup: a pane hidden again sends nothing.
          // Either way the last-sent cache is cleared, as when the first-resize
          // gate opens: sends dropped meanwhile must not dedupe a later fit.
          showAfterUpgrade = (settled = false, refit = false) => {
            if (hideTimer !== null) { clearTimeout(hideTimer); hideTimer = null; }
            const held = revealHoldRef.current === hold;
            const dropped = held ? revealDroppedRef.current : null;
            if (held) {
              revealHoldRef.current = null;
              revealDroppedRef.current = null;
              resetSentRef.current?.();
            }
            try {
              // Before the adoption settles: an adoption's first fit is still
              // held then (runFit returns at once), and the settle runs it.
              // The cold frame the reveal's frame held back paints after it.
              const fitted = held && refit && isVisibleRef.current && fitLikeLayout();
              if (fitted && paintOnRelease) coldFrameRevealRef.current?.paint();
              // No fit now (hidden again, an adoption or a selection still
              // pending): a measured send the hold dropped goes out as the
              // session's own size, so a recovered session still gets the
              // desk's first resize (#1847). Same size, so no SIGWINCH.
              if (!fitted && dropped && dropped.ptyId === ptyIdRef.current) {
                void sendResize(dropped.ptyId, dropped.cols, dropped.rows, true);
              }
              if (settled) adoptSettleRef.current?.(true);
            } finally {
              if (el) el.style.opacity = '';
            }
          };
          const show = showAfterUpgrade;
          // The bounded wait shows the pane with the cell it has: the hold
          // goes, and a build that comes later still refits below.
          hideTimer = setTimeout(() => { shownByTimer = true; show(false, true); }, WEBGL_UPGRADE_HIDE_MAX_MS);
          cancelUpgrade = webglUpgradeQueue.enqueue(() => {
            if (
              !isVisibleRef.current ||
              !loadWebglRef.current ||
              !disposeWebglRef.current ||
              webglContextPool.acquireWouldEvictShown(token) ||
              // Already on screen with its DOM frame: taking a hidden
              // terminal's context now would swap renderers under the reader.
              (shownByTimer && webglContextPool.acquireWouldEvict(token))
            ) {
              show(true, true);
              return;
            }
            const hadAddon = webglAddonRef.current !== null;
            try {
              webglContextPool.acquire(token, loadWebglRef.current, disposeWebglRef.current);
            } catch (err) {
              show(true, true);
              throw err;
            }
            if (hadAddon || !webglAddonRef.current) {
              show(true, true);
              return;
            }
            // Any fit so far measured the DOM renderer's cell. WebGL rounds
            // the cell down to whole device pixels, so at a fractional cell
            // width the DOM cell's grid holds fewer columns than the pane now
            // fits (a blank strip on the right) until something refits. Refit
            // through the same guard as the reveal: a live selection defers it.
            upgradeFitRaf = requestAnimationFrame(() => {
              upgradeFitRaf = null;
              // Outside the queue's try/catch: a throwing fit must not leave the
              // pane invisible. Still held: the release fits and sends. Released
              // by the bounded wait: that fit used the DOM cell, so refit here.
              try {
                if (revealHoldRef.current !== hold) fitLikeLayout();
              } finally {
                show(true, true);
              }
            });
          });
        }
      } else {
        // No upgrade will run for this reveal, so a slot freed later must not
        // make an adoption's first fit wait for one.
        adoptSettleRef.current?.(true);
      }
      // Defer fit to allow CSS display change to take effect before measuring.
      // Selection-preservation guard — workspace/tab switch then immediate
      // selection + Ctrl+C used to wipe the selection because this fit had
      // no guard (unlike ResizeObserver and font/theme paths). The next
      // ResizeObserver tick (after selection is released) handles the
      // deferred resize naturally.
      // The repaint, then the fit, once nothing held is left to parse.
      const fitAfterReveal = (): void => {
        // Issue #166 — repaint BEFORE the selection guard: refresh() does not
        // touch the selection, and a stale pane must repair on view-switch-back
        // even while a selection is live. This matters most on a fast switch
        // where the pool kept the old (possibly stale) context alive instead of
        // rebuilding it.
        // Fonts that settled while hidden left glyphs drawn with the fallback
        // font. The atlas is shared by every pane with the same config, so a
        // new renderer for this pane would get the same atlas back: clear it
        // for all of its panes at once, before the repaint and the fit.
        const staleAt = atlasStaleRef.current;
        if (staleAt !== null) {
          atlasStaleRef.current = null;
          if (staleAt === fontAtlasClears) {
            fontAtlasClears++;
            atlasGuard.recoverNow('fonts settled while hidden');
          }
        }
        glyphRepaintRef.current?.onVisible();
        // The WebGL build is still queued: the hold's release fits, then
        // paints the cold frame into the grid it keeps.
        if (revealHold && revealHoldRef.current === revealHold) {
          paintOnRelease = true;
          return;
        }
        if (!claimFit(terminalRef.current, pendingFitRef)) {
          console.debug('[Terminal] visibility fit deferred — active selection');
          return;
        }
        fit();
        // A fit that kept the width fires no resize to paint on.
        coldFrameRevealRef.current?.paint();
      };
      // The fit waits for both: held output parsed (at the width it was
      // written for) and xterm told the pane is on screen. An engine swap
      // replaces the terminal without re-running this effect (same ptyId), so
      // the end still clears the flag and fits whichever terminal the pane
      // has now; otherwise every later fit stays skipped.
      const endCatchup = (): void => {
        if (!seen || !parsed) return;
        if (revealCatchupRef.current !== catchup) return;
        revealCatchupRef.current = null;
        fitAfterReveal();
      };
      const id = requestAnimationFrame(() => {
        // Waiting: the end repaints and fits, not this frame.
        if (catchup) return;
        fitAfterReveal();
      });
      if (!seen) {
        cancelSeen = afterShownToRenderer(containerRef.current, () => {
          seen = true;
          revealShownRef.current = true;
          endCatchup();
        });
      }
      if (catchupTerm) {
        cancelCatchup = afterRevealCatchup(catchupTerm, () => {
          parsed = true;
          endCatchup();
        });
      }
      return () => {
        cancelAnimationFrame(id);
        // Hidden again or unmounted mid-catch-up: no fit for it.
        cancelSeen?.();
        cancelCatchup?.();
        if (catchup && revealCatchupRef.current === catchup) revealCatchupRef.current = null;
        cancelUpgrade?.();
        if (upgradeFitRaf !== null) cancelAnimationFrame(upgradeFitRaf);
        showAfterUpgrade?.();
      };
    }
    revealShownRef.current = false;
    // Hidden: keep the WebGL context ("A hidden terminal KEEPS its WebGL
    // context", near the top of this file). The pool evicts it if a visible
    // terminal needs the slot, hidden terminals first (setShown above).
  }, [isVisible, fit, startResync, sendResize]);

  // #766 — visibility-based size ownership. Report to the daemon whether this
  // pane is actually on screen: `isVisible` (workspace shown + active tab) AND
  // the window itself visible. While the report says hidden, the daemon lets a
  // phone reshape the PTY; while it says visible, the phone gets
  // `409 desk-owns-size` as before.
  //
  // #882 — the window half needs BOTH terms. `document.visibilityState` is a
  // constant `true` on Windows (measured: it does not change when the window is
  // covered, nor when it is MINIMIZED), so on that platform it contributed
  // nothing and minimising wmux never handed the size over. `windowDisplayed`
  // is main's answer to the same question, which it can actually see.
  const [docVisible, setDocVisible] = useState(() => document.visibilityState === 'visible');
  useEffect(() => {
    const onChange = () => setDocVisible(document.visibilityState === 'visible');
    document.addEventListener('visibilitychange', onChange);
    return () => document.removeEventListener('visibilitychange', onChange);
  }, []);
  const windowDisplayed = useWindowDisplayed();
  const prevWindowVisibleRef = useRef(docVisible && windowDisplayed);
  useEffect(() => {
    const { viewerVisible, windowVisible, refit } = decideViewerVisibility({
      paneVisible: deskVisible,
      docVisible,
      windowDisplayed,
      prevWindowVisible: prevWindowVisibleRef.current,
    });
    prevWindowVisibleRef.current = windowVisible;
    // Latest reported value, for the replay after a daemon reattach (that
    // effect is keyed on ptyId alone and must not capture a stale value).
    viewerVisibleRef.current = viewerVisible;
    reportViewerVisibility(ptyId, viewerVisible);
    // Reclaim on window-level reveal. Workspace/tab reveals re-fit via the
    // visibility effect above, but a restored window's container never
    // changed size, so no ResizeObserver tick fires — if a phone reshaped
    // the PTY while the window was hidden, nothing would take the size back.
    // fit() resizes unconditionally (no last-sent dedup), and the daemon
    // drops the SIGWINCH when the geometry is already ours, so this is free
    // when nothing changed.
    if (refit) fit();
  }, [ptyId, deskVisible, docVisible, windowDisplayed, fit]);

  const getSearchDecorations = useCallback(() => {
    const y = getComputedStyle(document.documentElement).getPropertyValue('--accent-yellow').trim();
    return {
      matchBackground: y + '40',
      matchBorder: y,
      matchOverviewRuler: y,
      activeMatchBackground: y + '80',
      activeMatchBorder: y,
      activeMatchColorOverviewRuler: y,
    };
  }, []);

  const findNext = useCallback((text: string, useRegex = false) => {
    searchAddonRef.current?.findNext(text, { decorations: getSearchDecorations(), regex: useRegex });
  }, [getSearchDecorations]);

  const findPrevious = useCallback((text: string, useRegex = false) => {
    searchAddonRef.current?.findPrevious(text, { decorations: getSearchDecorations(), regex: useRegex });
  }, [getSearchDecorations]);

  // #1641: the Settings toggle. Off disposes the addon (canvas, image store,
  // decoder) on every live terminal; on attaches it — idempotent per instance.
  useEffect(() => {
    if (terminalInstance) syncInlineImages(terminalInstance, inlineImagesEnabled);
  }, [terminalInstance, inlineImagesEnabled]);

  const clearSearch = useCallback(() => {
    searchAddonRef.current?.clearDecorations();
  }, []);

  /** Returns the current absolute scroll position: baseY + viewportY */
  const getScrollPosition = useCallback((): number => {
    const term = terminalRef.current;
    if (!term) return 0;
    return term.buffer.active.baseY + term.buffer.active.viewportY;
  }, []);

  /** Scrolls the terminal to the given absolute line number */
  const scrollToLine = useCallback((line: number) => {
    terminalRef.current?.scrollToLine(line);
  }, []);

  return { terminal: terminalRef, terminalInstance, fit, searchAddonRef, findNext, findPrevious, clearSearch, getScrollPosition, scrollToLine, retryConnection: () => retryReconnectRef.current?.() };
}
