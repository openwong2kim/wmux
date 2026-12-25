// Computer-use contract shared by main, the MCP tool and both native helpers.
//
// Two layers live here:
//   1. The agent-facing action set (`ComputerAction`) the MCP `computer` tool
//      accepts and main's `computer.*` RPC handlers carry.
//   2. The helper wire protocol: NDJSON over the helper's stdio. The helper's
//      first line is a `hello`; after that each line is a response to exactly
//      one request, matched by `id`. See docs/computer-use-design.md.
//
// Both native helpers (native/computer-use-windows, native/computer-use-macos)
// implement layer 2 verbatim; bump COMPUTER_PROTOCOL_VERSION on any
// incompatible change so main restarts or refuses a mismatched helper.

import { isActionDisposition, isComputerErrorCode, type ActionDisposition, type ComputerErrorPayload } from './errors';
import type { AgentMarker, AgentMarkerClearParams, AgentMarkerWaitParams } from './agentMarker';

export type { ActionDisposition } from './errors';

// 2: closed key vocabulary, `hotkey` as { modifiers, key }, and `target` on
// every control request (#1689). No helper ever spoke 1 in a release.
export const COMPUTER_PROTOCOL_VERSION = 2;

/** Accessibility-tree caps. Both helpers enforce the same numbers. */
export const TREE_MAX_NODES = 800;
export const TREE_MAX_DEPTH = 40;
export const TREE_TEXT_PREVIEW_CHARS = 120;

/** Snapshots stay addressable for this long, and the helper keeps this many. */
export const SNAPSHOT_TTL_MS = 120_000;
export const SNAPSHOT_CACHE_SIZE = 16;

/** Text at least this long is pasted through the clipboard instead of typed. */
export const TYPE_PASTE_THRESHOLD = 64;

/** Longest NDJSON line main accepts from a helper (base64 screenshots). */
export const HELPER_MAX_LINE_BYTES = 24 * 1024 * 1024;

export const HELPER_TIMEOUT_MS = {
  hello: 10_000,
  getAppState: 15_000,
  default: 8_000,
} as const;

/** The helper exits after this long without a request. */
export const HELPER_IDLE_EXIT_MS = 5 * 60_000;

// === Agent-facing actions ===

export const COMPUTER_OBSERVE_ACTIONS = ['capabilities', 'listApps', 'listWindows', 'getAppState', 'desktop'] as const;

/**
 * The read-only agent-desktop commands the `desktop` action takes (macOS);
 * main validates each one's args (src/main/computer/desktopCommands.ts).
 */
export const DESKTOP_COMMANDS = ['snapshot', 'find', 'get', 'is', 'list-surfaces', 'wait'] as const;
/**
 * The agent-desktop ref actions the `desktop` action takes (macOS). Each acts
 * on one ref from a window snapshot this agent took, in the background; they
 * go through computer.act, never through getAppState.
 */
export const DESKTOP_ACTION_COMMANDS = ['click', 'focus', 'select', 'toggle', 'check', 'uncheck', 'expand', 'collapse', 'scroll'] as const;
/** Longest single agent-desktop run; the runner cuts a longer request to this. */
export const DESKTOP_RUN_MAX_MS = 35_000;
/** What main waits beyond a run's own deadline for the runner's answer. */
export const DESKTOP_RUN_GRACE_MS = 5_000;
/** The list-apps run that checks an app name, before and after a command that names it. */
export const DESKTOP_LIST_APPS_TIMEOUT_MS = 10_000;
/** How long the per-app consent prompt waits for the person. */
export const COMPUTER_CONSENT_DEADLINE_MS = 120_000;
export const COMPUTER_CONTROL_ACTIONS = ['openApp', 'click', 'setValue', 'type', 'pressKey', 'hotkey', 'scroll'] as const;

/**
 * Helper methods a protocol-2 helper may not have. Main calls one only when the
 * helper's hello lists it in `capabilities.actions`, and otherwise answers
 * `unsupported_action` (openApp) or skips it (configure), so an older or
 * other-OS helper keeps working without a protocol bump.
 */
export const OPTIONAL_HELPER_METHODS = ['openApp', 'configure', 'markerWait', 'markerClear'] as const;
export const COMPUTER_ACTIONS = [...COMPUTER_OBSERVE_ACTIONS, ...COMPUTER_CONTROL_ACTIONS] as const;

export type ComputerObserveAction = (typeof COMPUTER_OBSERVE_ACTIONS)[number];
export type ComputerControlAction = (typeof COMPUTER_CONTROL_ACTIONS)[number];
export type ComputerAction = (typeof COMPUTER_ACTIONS)[number];

const CONTROL_SET: ReadonlySet<string> = new Set(COMPUTER_CONTROL_ACTIONS);

export function isControlAction(action: string): action is ComputerControlAction {
  return CONTROL_SET.has(action);
}

export type ObservationMode = 'ax' | 'vision' | 'both';
export const OBSERVATION_MODES: readonly ObservationMode[] = ['ax', 'vision', 'both'];

// === Key vocabulary ===
//
// The only key names that ever reach a helper. Main normalizes what the agent
// wrote (case, aliases such as `Return`, `Esc`, `cmd`) into these canonical
// spellings and refuses anything else with `invalid_argument`, so a helper
// maps a closed set to virtual-key codes / CGKeyCodes and never parses free
// text. A helper that receives a name outside this set must answer
// `invalid_argument`, not guess.

/**
 * `meta` is the Windows key on Windows and Command on macOS; `alt` is Option
 * on macOS. Modifiers are never sent as a key on their own (a bare Win key
 * opens Start), only alongside one.
 */
export type Modifier = 'ctrl' | 'alt' | 'shift' | 'meta';
export const MODIFIERS: readonly Modifier[] = ['ctrl', 'alt', 'shift', 'meta'];

export const NAMED_KEYS = [
  'Enter', 'Tab', 'Escape', 'Backspace', 'Delete', 'Space',
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
  'Home', 'End', 'PageUp', 'PageDown',
  'F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8', 'F9', 'F10', 'F11', 'F12',
] as const;
/** Letters are lower case on the wire; Shift is a modifier, not a spelling. */
export const LETTER_KEYS = 'abcdefghijklmnopqrstuvwxyz'.split('') as readonly string[];
export const DIGIT_KEYS = '0123456789'.split('') as readonly string[];

export type NamedKey = (typeof NAMED_KEYS)[number];
/** A canonical key: a NamedKey, a lower-case letter a–z or a digit 0–9. */
export type Key = NamedKey | string;

const KEY_BY_LOWER = new Map<string, Key>(
  [...NAMED_KEYS, ...LETTER_KEYS, ...DIGIT_KEYS].map((k) => [k.toLowerCase(), k]),
);
// Maps, not object literals: agent text such as "constructor" or "__proto__"
// must not resolve through Object.prototype.
const KEY_ALIASES = new Map<string, Key>(Object.entries({
  return: 'Enter', esc: 'Escape', del: 'Delete', back: 'Backspace', spacebar: 'Space', ' ': 'Space',
  up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight',
  pgup: 'PageUp', pgdn: 'PageDown', pagedn: 'PageDown',
}));
const MODIFIER_ALIASES = new Map<string, Modifier>(Object.entries({
  ctrl: 'ctrl', control: 'ctrl',
  alt: 'alt', option: 'alt', opt: 'alt',
  shift: 'shift',
  meta: 'meta', cmd: 'meta', command: 'meta', win: 'meta', windows: 'meta', super: 'meta',
}) as Array<[string, Modifier]>);

/** The canonical spelling of a key, or null when it is not in the vocabulary. */
export function normalizeKey(name: string): Key | null {
  if (typeof name !== 'string') return null;
  const lower = name === ' ' ? ' ' : name.trim().toLowerCase();
  return KEY_BY_LOWER.get(lower) ?? KEY_ALIASES.get(lower) ?? null;
}

/** The canonical modifier for a name (`cmd`, `Control`, `option`, …), or null. */
export function normalizeModifier(name: string): Modifier | null {
  if (typeof name !== 'string') return null;
  return MODIFIER_ALIASES.get(name.trim().toLowerCase()) ?? null;
}

export function isKey(value: unknown): value is Key {
  return typeof value === 'string' && KEY_BY_LOWER.get(value.toLowerCase()) === value;
}

export function isModifier(value: unknown): value is Modifier {
  return typeof value === 'string' && (MODIFIERS as readonly string[]).includes(value);
}

/**
 * Parses an agent's hotkey (`["ctrl", "shift", "t"]`, any order of modifiers)
 * into modifiers plus exactly one key. Returns a reason string when the chord
 * is not expressible in the vocabulary.
 */
export function parseHotkey(keys: readonly unknown[]): { modifiers: Modifier[]; key: Key } | { error: string } {
  const modifiers: Modifier[] = [];
  let key: Key | null = null;
  for (const raw of keys) {
    if (typeof raw !== 'string') return { error: 'hotkey keys must be strings' };
    const mod = normalizeModifier(raw);
    if (mod) {
      if (!modifiers.includes(mod)) modifiers.push(mod);
      continue;
    }
    const k = normalizeKey(raw);
    if (!k) return { error: `unknown key "${raw.slice(0, 20)}"` };
    if (key) return { error: 'a hotkey has exactly one non-modifier key' };
    key = k;
  }
  if (!key) return { error: 'a hotkey needs one non-modifier key, e.g. ["ctrl","s"]' };
  return { modifiers: MODIFIERS.filter((m) => modifiers.includes(m)), key };
}

/** For error messages and the tool description. */
export const KEY_VOCABULARY_TEXT =
  'Enter, Tab, Escape, Backspace, Delete, Space, ArrowUp/Down/Left/Right, Home, End, PageUp, PageDown, F1–F12, a–z, 0–9; modifiers ctrl, alt (option), shift, meta (cmd / Windows key)';

export type MouseButton = 'left' | 'right' | 'middle';
export type ScrollDirection = 'up' | 'down' | 'left' | 'right';

/**
 * How an action addresses its target. `index` needs the `snapshotId` it came
 * from; `x`/`y` are screenshot pixels of that same snapshot. Main converts
 * pixels to window points before the helper sees them.
 */
export interface TargetRef {
  snapshotId?: string;
  index?: number;
  x?: number;
  y?: number;
}

// === Helper-side data ===

export interface AppInfo {
  /** Stable id: bundle id on macOS, lower-cased exe path on Windows. */
  id: string;
  name: string;
  pid: number;
  /** Absolute executable path (Windows) or bundle path (macOS). */
  path: string;
  bundleId?: string;
  frontmost?: boolean;
}

export interface WindowInfo {
  id: string;
  appId: string;
  pid: number;
  title: string;
  /** Screen rectangle in logical points. */
  bounds: { x: number; y: number; width: number; height: number };
  focused?: boolean;
  minimized?: boolean;
  /** Windows only: the owning process runs at a higher integrity level. */
  elevated?: boolean;
  /** Windows only: the window class (`CabinetWClass` for a File Explorer folder window). */
  className?: string;
  /**
   * Windows only, File Explorer folder windows: the folder shown, as a
   * filesystem path or a shell parse name (`::{GUID}`). Absent when unknown.
   */
  shellLocation?: string;
  /**
   * Windows only, for an owned window such as a dialog: the id of the topmost
   * listed window of the same process that owns it, so a dialog of a dialog
   * names the main window. Absent when only hidden windows own it.
   */
  ownerId?: string;
}

export interface Screenshot {
  mime: 'image/jpeg' | 'image/png';
  /** Base64 image data. */
  data: string;
  width: number;
  height: number;
  /** Image pixels per window logical point (see scale.ts). */
  scale: number;
}

export type ScreenshotStatus =
  | { status: 'captured' }
  | { status: 'skipped' }
  | { status: 'failed'; error: ComputerErrorPayload };

export interface AppState {
  snapshotId: string;
  app: AppInfo;
  window: WindowInfo;
  /** Rendered tree text (format in docs/computer-use-design.md); absent in `vision` mode. */
  tree?: string;
  elementCount?: number;
  truncated?: boolean;
  screenshot?: Screenshot;
  screenshotStatus: ScreenshotStatus;
}

export type ActionMethod = 'accessibility' | 'synthetic' | 'clipboard';

/**
 * How the input reached the app. `background`: sent to the target app or
 * window alone, so the user's pointer, frontmost app and Space stay as they
 * were. `foreground`: real input, which brought the app to the front or moved
 * the pointer. A helper that does not report it leaves it out.
 */
export type ActionDelivery = 'background' | 'foreground';

export interface ActionResult {
  method: ActionMethod;
  /** `verified` only when the effect was read back (e.g. value after setValue). */
  verification: 'verified' | 'unverified';
  delivery?: ActionDelivery;
  disposition?: ActionDisposition;
  note?: string;
  /**
   * On an `unverified` type or setValue: what the field holds now, as an
   * excerpt of at most 120 characters (whitespace collapsed) that starts a
   * little before the first place it differs from the value before (or the
   * value set), or `[redacted]` for a password field. It is read from the
   * field the input went to (the indexed field, or the window the posted
   * keys went to); after real keys it is left out once focus has left that
   * field. Left out too when the value could not be read, and by helpers
   * that do not report it.
   */
  observedValue?: string;
}

/**
 * Which ways of sending input without real input this machine has, probed
 * when the helper starts. Each flag means the same on every OS; on macOS the
 * private SkyLight calls behind them change across releases. Whether an
 * action went that way is its result's `delivery`. A helper that does not
 * report it leaves `input` out.
 */
export interface HelperInputCapabilities {
  /** Pointer events sent to one window of the target app, the user's pointer left where it is. */
  backgroundPointer: boolean;
  /** Giving the target window focus without raising it or changing the frontmost app. */
  focusWithoutRaise: boolean;
  /**
   * Key events sent that way reach Chromium-based apps. Without it, those
   * apps drop such keys, so their keys need real input. On macOS this is the
   * key-event authentication message (SLSEventAuthenticationMessage, macOS 15
   * and later).
   */
  keyAuth: boolean;
  /**
   * The helper honours `foreground: 'refuse'` on input methods (answers
   * `needs_foreground` instead of using real input, see ForegroundMode). Main
   * runs actions in per-app lanes only for a helper that says so; without it
   * every input action takes the foreground lease, as before.
   */
  deferForeground?: boolean;
  /** The helper honours `awayMs`. Main treats a helper without it as if the user never lends the front. */
  whenAway?: boolean;
}

const HELPER_INPUT_CAPABILITIES = ['backgroundPointer', 'focusWithoutRaise', 'keyAuth'] as const;

export interface HelperCapabilities {
  actions: string[];
  modes: ObservationMode[];
  permissions: { accessibility: boolean; screenRecording: boolean };
  input?: HelperInputCapabilities;
}

export interface HelperHello {
  type: 'hello';
  protocolVersion: number;
  os: 'win32' | 'darwin';
  helperVersion: string;
  capabilities: HelperCapabilities;
}

/**
 * The window main vetted for a control request (the snapshot's window). Sent
 * with every control method so the helper re-checks it right before each
 * input batch, where only the helper can do it without a race:
 *   - keyboard batches (type, pressKey, hotkey, synthetic setValue): the
 *     foreground window must be `windowId`, owned by `pid`;
 *   - pointer batches at a point (click, scroll): the window under the point
 *     must be owned by `pid`.
 * Otherwise the helper sends nothing and answers `window_not_focused`.
 * Semantic actions on an element (UIA patterns, AXPress, AXSetValue) only
 * need the element to still belong to `pid`.
 */
export interface ControlTarget {
  pid: number;
  windowId: string;
}

/**
 * Whether an input method may use real (foreground) input. `allow` (the
 * default, and what a helper without `input.deferForeground` always does):
 * background first where the helper can, real input otherwise. `refuse`: only
 * background; where the helper would need real input it answers
 * `needs_foreground` instead, and main decides (it takes the foreground lease
 * and re-sends once with `allow`; docs/computer-use-design.md, Input lanes).
 *
 * RULE: a helper may answer `needs_foreground` ONLY when nothing was posted or
 * sent for that action: no input event, no posted message, no UIA pattern
 * call, no focus request. If anything went out before it found it needs the
 * foreground, it ends as it would today (an error with
 * `delivered_unverified`, or an unverified result), never `needs_foreground`:
 * main's re-send in `allow` mode would send the same input twice. On macOS an
 * accessibility focus attribute set (AXFocusedWindow, AXFocused) is not
 * counted as sent: it is no input, and the re-send only sets the same focus
 * again.
 */
export type ForegroundMode = 'allow' | 'refuse';

export const FOREGROUND_MODES: readonly ForegroundMode[] = ['allow', 'refuse'];

/*
 * `tryBackground` on an input method but setValue (optional, default false;
 * Windows): post to a window class nobody measured. Such a program may act
 * where the user's real pointer is, so the agent has to ask for it, and the
 * result is unverified with a note. Window classes known not to take posted
 * input are not tried.
 *
 * `neverFront` on the same methods (set by main when the user never lets
 * agents bring windows to the front): the helper also posts to MFC, Qt and
 * WinForms windows and dialogs, which mostly work that way. Without it they
 * get real input, as a handler of theirs may read the real pointer. The front
 * also goes back when the program opened a menu or a window, comes forward up to
 * 3 s late, or the user is typing, unless they switched windows themselves.
 *
 * `awayMs` on an input method and on `openApp` (set by main when the user lets
 * agents do that only while away): away means no keyboard or mouse input of the
 * user's for that long; only the helper can tell its own apart. While they are
 * there, an action that may use real input answers `front_not_allowed`, and
 * background input works as under `neverFront`. When they come back, an action
 * under way stops with the same code, and the window they had in front gets the
 * front back, also between two actions. Only for a helper that says `whenAway`.
 *
 * `keepFront` on an input method (optional, default false): after real input
 * or an accessibility call that brought the target window to the front, the
 * Windows helper gives the front back to the window that had it, which closes
 * anything in the target that goes away on focus loss (a menu, a command
 * palette, a flyout). `keepFront: true` leaves the target in front. The
 * result's note says when the front was given back or why it was not.
 */

/**
 * Methods a helper implements. Coordinates here are window logical points.
 *
 * Held input: every control batch sends its own key-up / button-up events,
 * even when it fails part-way. The helper tracks every key and button it has
 * pressed and not yet released (named keys, letters and digits as well as
 * modifiers and mouse buttons). On stdin EOF or a termination signal it
 * releases all of them before exiting. A helper that was killed outright
 * cannot, so main starts a fresh one and sends `releaseInput` at once
 * (HelperProcess). Main sends one request at a time, so only the request that
 * was cut off can have left input down, and main names what it sent:
 * `releaseInput { keys?, modifiers?, buttons? }`.
 *   - A helper releases every key and button it tracked itself, plus the
 *     listed ones (a fresh process tracked nothing, so the list is what
 *     counts).
 *   - With no fields at all (nothing known), it releases the four modifiers
 *     and the three mouse buttons, never a blanket list of ordinary keys: a
 *     stray key-up lands in whatever window is in front, and pages act on
 *     key-up (Enter submits a search field).
 *   - `released: true` means every up event it meant to send was posted.
 * Main fails control requests closed until a release answers true.
 */
export interface ReleaseInputParams {
  keys?: Key[];
  modifiers?: Modifier[];
  buttons?: MouseButton[];
}

export interface HelperMethods {
  capabilities: { params: Record<string, never>; result: HelperCapabilities };
  listApps: { params: Record<string, never>; result: { apps: AppInfo[] } };
  listWindows: { params: { app?: string }; result: { windows: WindowInfo[] } };
  /** Resolves an app/window selector without walking the tree (for policy checks). */
  resolveTarget: { params: { app: string; window?: string }; result: { app: AppInfo; window: WindowInfo } };
  getAppState: {
    params: { app: string; window?: string; mode: ObservationMode; maxNodes: number; maxDepth: number };
    result: AppState;
  };
  click: {
    params: {
      snapshotId: string;
      target: ControlTarget;
      index?: number;
      point?: { x: number; y: number };
      button: MouseButton;
      clickCount: number;
      modifiers: Modifier[];
      foreground?: ForegroundMode;
      keepFront?: boolean; tryBackground?: boolean; neverFront?: boolean; awayMs?: number;
      marker?: AgentMarker;
    };
    result: ActionResult;
  };
  setValue: {
    params: { snapshotId: string; target: ControlTarget; index: number; value: string; foreground?: ForegroundMode; keepFront?: boolean; awayMs?: number; marker?: AgentMarker };
    result: ActionResult;
  };
  type: {
    params: { snapshotId: string; target: ControlTarget; index?: number; text: string; foreground?: ForegroundMode; keepFront?: boolean; tryBackground?: boolean; neverFront?: boolean; awayMs?: number; marker?: AgentMarker };
    result: ActionResult;
  };
  /** `key` is canonical (normalizeKey); never a modifier on its own. */
  pressKey: {
    params: { snapshotId: string; target: ControlTarget; key: Key; repeat: number; foreground?: ForegroundMode; keepFront?: boolean; tryBackground?: boolean; neverFront?: boolean; awayMs?: number; marker?: AgentMarker };
    result: ActionResult;
  };
  /** Modifiers down in MODIFIERS order, `key` down/up, modifiers up in reverse. */
  hotkey: {
    params: { snapshotId: string; target: ControlTarget; modifiers: Modifier[]; key: Key; foreground?: ForegroundMode; keepFront?: boolean; tryBackground?: boolean; neverFront?: boolean; awayMs?: number; marker?: AgentMarker };
    result: ActionResult;
  };
  scroll: {
    params: {
      snapshotId: string;
      target: ControlTarget;
      index?: number;
      point?: { x: number; y: number };
      direction: ScrollDirection;
      amount: number;
      foreground?: ForegroundMode;
      keepFront?: boolean; tryBackground?: boolean; neverFront?: boolean; awayMs?: number;
      marker?: AgentMarker;
    };
    result: ActionResult;
  };
  /** Up events for what the helper tracked plus the listed input (see Held input above). Always safe. */
  releaseInput: { params: ReleaseInputParams; result: { released: boolean } };
  /**
   * Optional (OPTIONAL_HELPER_METHODS). Launches the app if it is not running,
   * brings it to the foreground, and makes sure it has a window (reopens one
   * when it has none). `app` is a listApps id, a bundle id, an app name or an
   * absolute .app path. `window` is null only when the app has no window even
   * after reopening (a menu-bar-only app), or while the screen is locked: then
   * the app is only started, and `note` says so.
   */
  openApp: { params: { app: string; awayMs?: number; marker?: AgentMarker }; result: { app: AppInfo; window: WindowInfo | null; note?: string } };
  /**
   * Optional (OPTIONAL_HELPER_METHODS). Runtime switches main pushes after the
   * hello and whenever Settings change. `overlay`: draw the agent cursor and
   * the halo around the target window while an input action runs.
   */
  configure: { params: { overlay: boolean }; result: { ok: true } };
  /**
   * Optional (OPTIONAL_HELPER_METHODS). Shows an agent's marker as waiting on
   * a window while its input waits for the foreground lease (agentMarker.ts).
   * Main calls it only for a helper that lists it, fire-and-forget.
   */
  markerWait: { params: AgentMarkerWaitParams; result: { ok: true } };
  /** Optional (OPTIONAL_HELPER_METHODS). Removes that agent's marker at once. */
  markerClear: { params: AgentMarkerClearParams; result: { ok: true } };
}

export type HelperMethod = keyof HelperMethods;

export interface HelperRequest<M extends HelperMethod = HelperMethod> {
  id: number;
  method: M;
  params: HelperMethods[M]['params'];
}

export type HelperResponse =
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: ComputerErrorPayload };

export type HelperLine =
  | { kind: 'hello'; hello: HelperHello }
  | { kind: 'response'; response: HelperResponse }
  | { kind: 'invalid'; reason: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isInputCapabilities(value: unknown): value is HelperInputCapabilities {
  return isRecord(value)
    && HELPER_INPUT_CAPABILITIES.every((key) => typeof value[key] === 'boolean')
    && [value.deferForeground, value.whenAway].every((flag) => flag === undefined || typeof flag === 'boolean');
}

/**
 * Parses one NDJSON line from a helper. Never throws: a malformed line comes
 * back as `invalid` so the caller can decide to kill the helper.
 */
export function parseHelperLine(line: string): HelperLine {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return { kind: 'invalid', reason: 'not JSON' };
  }
  if (!isRecord(value)) return { kind: 'invalid', reason: 'not an object' };

  if (value.type === 'hello') {
    const caps = value.capabilities;
    if (
      typeof value.protocolVersion !== 'number' ||
      (value.os !== 'win32' && value.os !== 'darwin') ||
      typeof value.helperVersion !== 'string' ||
      !isRecord(caps) ||
      !Array.isArray(caps.actions) ||
      !Array.isArray(caps.modes) ||
      !isRecord(caps.permissions)
    ) {
      return { kind: 'invalid', reason: 'malformed hello' };
    }
    // Advisory: a malformed set is dropped, not a reason to refuse the helper.
    if (caps.input !== undefined && !isInputCapabilities(caps.input)) {
      const { input: _dropped, ...rest } = caps;
      return { kind: 'hello', hello: { ...value, capabilities: rest } as unknown as HelperHello };
    }
    return { kind: 'hello', hello: value as unknown as HelperHello };
  }

  if (typeof value.id !== 'number' || !Number.isInteger(value.id)) {
    return { kind: 'invalid', reason: 'missing id' };
  }
  if (value.ok === true) {
    return { kind: 'response', response: { id: value.id, ok: true, result: value.result } };
  }
  if (value.ok === false && isRecord(value.error)) {
    const { code, message, disposition } = value.error;
    return {
      kind: 'response',
      response: {
        id: value.id,
        ok: false,
        error: {
          code: isComputerErrorCode(code) ? code : 'internal',
          message: typeof message === 'string' ? message : 'helper error',
          ...(isActionDisposition(disposition) && { disposition }),
        },
      },
    };
  }
  return { kind: 'invalid', reason: 'missing ok' };
}

export function encodeHelperRequest(request: HelperRequest): string {
  return `${JSON.stringify(request)}\n`;
}
