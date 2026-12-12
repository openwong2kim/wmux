/**
 * Unit tests for the prefix-mode action registry and pass-through helper.
 *
 * The repository's vitest config runs in `node` environment without JSDOM, so
 * we can't dispatch real `KeyboardEvent`s through `window.addEventListener`.
 * Instead we exercise the two pure pieces of the prefix machinery directly:
 *
 *   1. `ctrlByteForKeyCode` — maps a `Key<X>` `e.code` to its ASCII control
 *      byte. This is what powers tmux-style prefix pass-through (`Ctrl+B
 *      Ctrl+B` → write `\x02` into the nested PTY).
 *
 *   2. `createPrefixActions(deps)` — factory that builds the action registry
 *      consumed inside `useKeyboard`'s effect. Each action is invoked with
 *      mock store/electronAPI/document and observed for the correct side
 *      effects (store mutations, IPC calls, custom events).
 *
 * Together they cover every branch added by the tmux-compat work (rename
 * workspace, kill workspace, show cheat sheet, pass-through byte mapping) plus
 * the pre-existing actions, without needing a browser harness.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  ctrlByteForKeyCode,
  createPrefixActions,
  resolvePrefixActionId,
  clampFontSize,
  type PrefixActionDeps,
} from '../useKeyboard';
import { defaultBindings, resolveShortcut } from '../../../shared/keymap';
import { DEFAULT_PREFIX_CONFIG } from '../../../shared/types';
import type { Pane } from '../../../shared/types';
import { EMPTY_FILTER } from '../../components/Sidebar/workspaceFilter';

// ─── ctrlByteForKeyCode ─────────────────────────────────────────────────────

describe('ctrlByteForKeyCode', () => {
  it('maps KeyA → \\x01 (Ctrl+A)', () => {
    expect(ctrlByteForKeyCode('KeyA')).toBe('\x01');
  });

  it('maps KeyB → \\x02 (Ctrl+B, the tmux default)', () => {
    expect(ctrlByteForKeyCode('KeyB')).toBe('\x02');
  });

  it('maps KeyM → \\x0d (Ctrl+M, same byte as CR)', () => {
    expect(ctrlByteForKeyCode('KeyM')).toBe('\x0d');
  });

  it('maps KeyZ → \\x1a (Ctrl+Z, SIGTSTP)', () => {
    expect(ctrlByteForKeyCode('KeyZ')).toBe('\x1a');
  });

  it('returns null for non-letter codes (digits, symbols, function keys)', () => {
    // Anything other than `Key[A-Z]` falls through to a silent exit in the
    // pass-through branch — no random control byte gets emitted.
    expect(ctrlByteForKeyCode('Digit1')).toBeNull();
    expect(ctrlByteForKeyCode('Space')).toBeNull();
    expect(ctrlByteForKeyCode('F7')).toBeNull();
    expect(ctrlByteForKeyCode('Semicolon')).toBeNull();
    expect(ctrlByteForKeyCode('Backquote')).toBeNull();
    expect(ctrlByteForKeyCode('')).toBeNull();
  });

  it('rejects lowercase / malformed inputs (codes are case-sensitive)', () => {
    expect(ctrlByteForKeyCode('keyA')).toBeNull();
    expect(ctrlByteForKeyCode('Key1')).toBeNull();
    expect(ctrlByteForKeyCode('KeyAB')).toBeNull();
  });
});

// ─── createPrefixActions ────────────────────────────────────────────────────

interface MockState {
  workspaces: Array<{ id: string; rootPane: Pane; activePaneId: string }>;
  activeWorkspaceId: string;
  splitPane: ReturnType<typeof vi.fn>;
  closePane: ReturnType<typeof vi.fn>;
  addWorkspace: ReturnType<typeof vi.fn>;
  removeWorkspace: ReturnType<typeof vi.fn>;
  setActiveWorkspace: ReturnType<typeof vi.fn>;
  setAppRoute: ReturnType<typeof vi.fn>;
  togglePaneZoom: ReturnType<typeof vi.fn>;
  toggleCommandPalette: ReturnType<typeof vi.fn>;
  focusPaneDirection: ReturnType<typeof vi.fn>;
  setCheatSheetForceShown: ReturnType<typeof vi.fn>;
  stashPane: ReturnType<typeof vi.fn>;
  // The Ctrl+N / next-prev workspace list reads the sidebar's filter and search.
  sidebarFilter: typeof EMPTY_FILTER;
  sidebarSearch: string;
  moa?: { hq: { workspaceId: string | null } };
  pushToast?: ReturnType<typeof vi.fn>;
}

function makeLeaf(paneId: string, ptyIds: string[]): Pane {
  return {
    id: paneId,
    type: 'leaf',
    surfaces: ptyIds.map((p, i) => ({
      id: `${paneId}-s${i}`,
      ptyId: p,
      title: 'Terminal',
      shell: '/bin/bash',
      cwd: '/tmp',
    })),
    activeSurfaceId: ptyIds.length > 0 ? `${paneId}-s0` : '',
  };
}

function makeBranch(id: string, children: Pane[]): Pane {
  return {
    id,
    type: 'branch',
    direction: 'horizontal',
    children,
    sizes: children.map(() => 1 / children.length),
  };
}

function makeMockStore(overrides: Partial<MockState> = {}): {
  store: PrefixActionDeps['store'];
  state: MockState;
} {
  const leaf = makeLeaf('p1', ['pty-1']);
  const state: MockState = {
    workspaces: [
      { id: 'w1', rootPane: leaf, activePaneId: 'p1' },
      { id: 'w2', rootPane: makeLeaf('p2', ['pty-2']), activePaneId: 'p2' },
    ],
    activeWorkspaceId: 'w1',
    splitPane: vi.fn(),
    closePane: vi.fn(),
    addWorkspace: vi.fn(),
    removeWorkspace: vi.fn(),
    setActiveWorkspace: vi.fn(),
    setAppRoute: vi.fn(),
    togglePaneZoom: vi.fn(),
    toggleCommandPalette: vi.fn(),
    focusPaneDirection: vi.fn(),
    setCheatSheetForceShown: vi.fn(),
    stashPane: vi.fn(),
    sidebarFilter: EMPTY_FILTER,
    sidebarSearch: '',
    ...overrides,
  };
  const store = {
    getState: () => state,
  } as unknown as PrefixActionDeps['store'];
  return { store, state };
}

function makeMockDeps(overrides: Partial<MockState> = {}): {
  deps: PrefixActionDeps;
  state: MockState;
  disposeMock: ReturnType<typeof vi.fn>;
  hideMock: ReturnType<typeof vi.fn>;
  dispatchMock: ReturnType<typeof vi.fn>;
} {
  const { store, state } = makeMockStore(overrides);
  // Keep the original vi.fn() instances around so tests can call .mock.calls
  // without fighting the PrefixActionDeps type signature (which only sees
  // a plain `(id: string) => void`).
  const disposeMock = vi.fn();
  const hideMock = vi.fn();
  const dispatchMock = vi.fn();
  const electronAPI = {
    window: { hide: hideMock },
    pty: { dispose: disposeMock },
  };
  const doc = { dispatchEvent: dispatchMock };
  const deps: PrefixActionDeps = { store, electronAPI, doc };
  return { deps, state, disposeMock, hideMock, dispatchMock };
}

describe('createPrefixActions — registry shape', () => {
  it('exposes every action ID referenced by DEFAULT_PREFIX_CONFIG.bindings', () => {
    const { deps } = makeMockDeps();
    const actions = createPrefixActions(deps);
    const usedActionIds = new Set(Object.values(DEFAULT_PREFIX_CONFIG.bindings));
    for (const id of usedActionIds) {
      expect(actions[id]).toBeTypeOf('function');
    }
  });

  it('keeps all THREE prefix lists aligned (registry, defaults, settings UI)', () => {
    // The registry doc comment warns that createPrefixActions,
    // DEFAULT_PREFIX_CONFIG.bindings and SettingsPanel's PREFIX_ACTION_IDS must
    // stay in sync. The first two are checked above; the third lives in a
    // component that is expensive to mount, so read it out of the source. An
    // action missing from PREFIX_ACTION_IDS silently vanishes from Settings —
    // it still works, but the user can never see or rebind it.
    const settingsSrc = fs.readFileSync(
      path.join(__dirname, '..', '..', 'components', 'Settings', 'SettingsPanel.tsx'),
      'utf-8',
    );
    const arrayLiteral = /const PREFIX_ACTION_IDS = \[([\s\S]*?)\] as const;/.exec(settingsSrc);
    expect(arrayLiteral, 'PREFIX_ACTION_IDS array not found in SettingsPanel').not.toBeNull();
    const settingsIds = new Set(
      Array.from(arrayLiteral![1].matchAll(/'([^']+)'/g), (m) => m[1]),
    );

    const { deps } = makeMockDeps();
    const registryIds = Object.keys(createPrefixActions(deps));

    expect([...registryIds].sort()).toEqual([...settingsIds].sort());

    // And every default binding points at something all three lists know.
    for (const id of Object.values(DEFAULT_PREFIX_CONFIG.bindings)) {
      expect(settingsIds.has(id), `${id} is bound by default but missing from Settings`).toBe(true);
    }
  });

  it('includes the three tmux-compat actions added in the prefix expansion', () => {
    const { deps } = makeMockDeps();
    const actions = createPrefixActions(deps);
    expect(actions.renameWorkspace).toBeTypeOf('function');
    expect(actions.killWorkspace).toBeTypeOf('function');
    expect(actions.showCheatSheet).toBeTypeOf('function');
  });
});

describe('createPrefixActions — split / pane actions', () => {
  it('splitHorizontal calls store.splitPane with active pane id + "horizontal"', () => {
    const { deps, state } = makeMockDeps();
    createPrefixActions(deps).splitHorizontal();
    expect(state.splitPane).toHaveBeenCalledWith('p1', 'horizontal');
  });

  it('splitVertical calls store.splitPane with "vertical"', () => {
    const { deps, state } = makeMockDeps();
    createPrefixActions(deps).splitVertical();
    expect(state.splitPane).toHaveBeenCalledWith('p1', 'vertical');
  });

  it('closePane disposes every PTY in the active leaf before calling closePane', () => {
    const { deps, disposeMock, state } = makeMockDeps({
      workspaces: [
        {
          id: 'w1',
          rootPane: makeLeaf('p1', ['pty-a', 'pty-b']),
          activePaneId: 'p1',
        },
      ],
    });
    createPrefixActions(deps).closePane();
    expect(disposeMock).toHaveBeenCalledWith('pty-a');
    expect(disposeMock).toHaveBeenCalledWith('pty-b');
    expect(state.closePane).toHaveBeenCalledWith('p1');
  });

  it('toggleZoom delegates to store.togglePaneZoom on the active pane', () => {
    const { deps, state } = makeMockDeps();
    createPrefixActions(deps).toggleZoom();
    expect(state.togglePaneZoom).toHaveBeenCalledWith('p1');
  });
});

describe('createPrefixActions — workspace actions', () => {
  it('newWorkspace calls store.addWorkspace', () => {
    const { deps, state } = makeMockDeps();
    createPrefixActions(deps).newWorkspace();
    expect(state.addWorkspace).toHaveBeenCalledTimes(1);
  });

  it('nextWorkspace wraps from the last workspace back to the first', () => {
    const { deps, state } = makeMockDeps({ activeWorkspaceId: 'w2' });
    createPrefixActions(deps).nextWorkspace();
    expect(state.setActiveWorkspace).toHaveBeenCalledWith('w1');
    // Switching workspace leaves any rail page for Workspaces.
    expect(state.setAppRoute).toHaveBeenCalledWith('workspaces');
  });

  it('prevWorkspace wraps from the first workspace to the last', () => {
    const { deps, state } = makeMockDeps({ activeWorkspaceId: 'w1' });
    createPrefixActions(deps).prevWorkspace();
    expect(state.setActiveWorkspace).toHaveBeenCalledWith('w2');
  });

  // A bot's worker is on the Bots page only, so Alt+Up/Down skips it like the
  // sidebar and the digits do.
  it('next/prevWorkspace skip a bot worker and leave one to the listed workspaces', () => {
    const ws = [
      { id: 'w1', rootPane: makeLeaf('p1', []), activePaneId: 'p1' },
      { id: 'bot-task', rootPane: makeLeaf('pb', []), activePaneId: 'pb' },
      { id: 'w2', rootPane: makeLeaf('p2', []), activePaneId: 'p2' },
    ];
    const fanoutOrigin = { 'bot-task': { kind: 'bot', botId: 'bot-1' } };
    const next = makeMockDeps({ workspaces: ws, activeWorkspaceId: 'w1', fanoutOrigin } as never);
    createPrefixActions(next.deps).nextWorkspace();
    expect(next.state.setActiveWorkspace).toHaveBeenCalledWith('w2');
    const prev = makeMockDeps({ workspaces: ws, activeWorkspaceId: 'w2', fanoutOrigin } as never);
    createPrefixActions(prev.deps).prevWorkspace();
    expect(prev.state.setActiveWorkspace).toHaveBeenCalledWith('w1');
    const fromWorker = makeMockDeps({ workspaces: ws, activeWorkspaceId: 'bot-task', fanoutOrigin } as never);
    createPrefixActions(fromWorker.deps).nextWorkspace();
    expect(fromWorker.state.setActiveWorkspace).toHaveBeenCalledWith('w1');
  });

  it('next/prevWorkspace are no-ops when only one workspace exists', () => {
    const { deps, state } = makeMockDeps({
      workspaces: [{ id: 'w1', rootPane: makeLeaf('p1', []), activePaneId: 'p1' }],
    });
    const actions = createPrefixActions(deps);
    actions.nextWorkspace();
    actions.prevWorkspace();
    expect(state.setActiveWorkspace).not.toHaveBeenCalled();
  });
});

describe('createPrefixActions — tmux compat (new in 2026-05-18 expansion)', () => {
  it('renameWorkspace dispatches the wmux:rename-workspace custom event', () => {
    const { deps, dispatchMock } = makeMockDeps();
    createPrefixActions(deps).renameWorkspace();
    expect(dispatchMock).toHaveBeenCalledTimes(1);
    const evt = dispatchMock.mock.calls[0][0] as Event;
    expect(evt).toBeInstanceOf(Event);
    expect(evt.type).toBe('wmux:rename-workspace');
  });

  it('killWorkspace disposes every PTY in the workspace tree before removeWorkspace', () => {
    // Nested branch with two terminal leaves — both PTYs must be cleaned up
    // before the workspace itself is removed, matching the Ctrl+Shift+W path
    // in useKeyboard.ts.
    const nested = makeBranch('root', [
      makeLeaf('p1', ['pty-deep-1']),
      makeBranch('inner', [
        makeLeaf('p2', ['pty-deep-2', 'pty-deep-3']),
        makeLeaf('p3', ['pty-deep-4']),
      ]),
    ]);
    const { deps, state, disposeMock } = makeMockDeps({
      workspaces: [
        { id: 'w1', rootPane: nested, activePaneId: 'p1' },
        { id: 'w2', rootPane: makeLeaf('p9', ['pty-other']), activePaneId: 'p9' },
      ],
    });
    createPrefixActions(deps).killWorkspace();

    const disposed = disposeMock.mock.calls.map((c: unknown[]) => c[0] as string);
    expect(disposed.sort()).toEqual(['pty-deep-1', 'pty-deep-2', 'pty-deep-3', 'pty-deep-4']);
    expect(state.removeWorkspace).toHaveBeenCalledWith('w1');

    // PTY dispose must precede workspace removal — otherwise the daemon
    // forgets which session owned the panes and leaks the processes.
    const disposeOrder = disposeMock.mock.invocationCallOrder;
    const removeOrder = state.removeWorkspace.mock.invocationCallOrder[0];
    for (const order of disposeOrder) {
      expect(order).toBeLessThan(removeOrder);
    }
  });

  it('killWorkspace refuses the last workspace before disposing anything, with a toast', () => {
    // The store keeps the operator's last workspace; disposing first would
    // leave it open with every session dead.
    const pushToast = vi.fn();
    const w1 = { id: 'w1', rootPane: makeLeaf('p1', ['pty-1']), activePaneId: 'p1' };
    const { deps, state, disposeMock } = makeMockDeps({ workspaces: [w1], pushToast });
    createPrefixActions(deps).killWorkspace();
    expect(disposeMock).not.toHaveBeenCalled();
    expect(state.removeWorkspace).not.toHaveBeenCalled();
    expect(pushToast).toHaveBeenCalledTimes(1);
  });

  it('killWorkspace is a no-op when no active workspace is found', () => {
    const { deps, state, disposeMock } = makeMockDeps({
      activeWorkspaceId: 'does-not-exist',
    });
    createPrefixActions(deps).killWorkspace();
    expect(disposeMock).not.toHaveBeenCalled();
    expect(state.removeWorkspace).not.toHaveBeenCalled();
  });

  it('showCheatSheet flips cheatSheetForceShown via the store setter', () => {
    const { deps, state } = makeMockDeps();
    createPrefixActions(deps).showCheatSheet();
    expect(state.setCheatSheetForceShown).toHaveBeenCalledWith(true);
  });
});

describe('createPrefixActions — focus directions', () => {
  it.each([
    ['focusUp', 'up'],
    ['focusDown', 'down'],
    ['focusLeft', 'left'],
    ['focusRight', 'right'],
  ] as const)('%s calls focusPaneDirection("%s")', (actionId, dir) => {
    const { deps, state } = makeMockDeps();
    createPrefixActions(deps)[actionId]();
    expect(state.focusPaneDirection).toHaveBeenCalledWith(dir);
  });
});

describe('createPrefixActions — misc', () => {
  it('hideWindow calls electronAPI.window.hide', () => {
    const { deps, hideMock } = makeMockDeps();
    createPrefixActions(deps).hideWindow();
    expect(hideMock).toHaveBeenCalledTimes(1);
  });

  it('commandPalette calls store.toggleCommandPalette', () => {
    const { deps, state } = makeMockDeps();
    createPrefixActions(deps).commandPalette();
    expect(state.toggleCommandPalette).toHaveBeenCalledTimes(1);
  });
});

// ─── DEFAULT_PREFIX_CONFIG ──────────────────────────────────────────────────

describe('DEFAULT_PREFIX_CONFIG — tmux-compat bindings', () => {
  it('binds "," to renameWorkspace', () => {
    expect(DEFAULT_PREFIX_CONFIG.bindings[',']).toBe('renameWorkspace');
  });

  it('binds "&" to killWorkspace', () => {
    expect(DEFAULT_PREFIX_CONFIG.bindings['&']).toBe('killWorkspace');
  });

  it('binds "?" to showCheatSheet', () => {
    expect(DEFAULT_PREFIX_CONFIG.bindings['?']).toBe('showCheatSheet');
  });

  it('keeps the existing tmux conventions ("%", \'"\', x, c, n, p, d, z, :)', () => {
    // Regression guard — the new bindings must not displace the original
    // set. If any of these drift, users' muscle memory breaks.
    expect(DEFAULT_PREFIX_CONFIG.bindings['%']).toBe('splitHorizontal');
    expect(DEFAULT_PREFIX_CONFIG.bindings['"']).toBe('splitVertical');
    expect(DEFAULT_PREFIX_CONFIG.bindings.x).toBe('closePane');
    expect(DEFAULT_PREFIX_CONFIG.bindings.c).toBe('newWorkspace');
    expect(DEFAULT_PREFIX_CONFIG.bindings.n).toBe('nextWorkspace');
    expect(DEFAULT_PREFIX_CONFIG.bindings.p).toBe('prevWorkspace');
    expect(DEFAULT_PREFIX_CONFIG.bindings.d).toBe('hideWindow');
    expect(DEFAULT_PREFIX_CONFIG.bindings.z).toBe('toggleZoom');
    expect(DEFAULT_PREFIX_CONFIG.bindings[':']).toBe('commandPalette');
  });

  it('default prefix trigger key is KeyB (Ctrl+B)', () => {
    expect(DEFAULT_PREFIX_CONFIG.key).toBe('KeyB');
  });
});

// ─── Sanity: prefix re-entry produces the right pass-through byte ───────────

describe('ctrlByteForKeyCode + DEFAULT_PREFIX_CONFIG — wired-up sanity', () => {
  it('pass-through for the default Ctrl+B prefix produces 0x02', () => {
    // The bridge between DEFAULT_PREFIX_CONFIG.key and the pass-through
    // pipeline: when a user presses Ctrl+B Ctrl+B with the default config,
    // useKeyboard hands DEFAULT_PREFIX_CONFIG.key (== 'KeyB') to
    // ctrlByteForKeyCode and writes the result into the active PTY. If this
    // pair drifts, nested tmux silently breaks.
    const byte = ctrlByteForKeyCode(DEFAULT_PREFIX_CONFIG.key);
    expect(byte).toBe('\x02');
  });
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe('useKeyboard handler — Ctrl+T terminal creation', () => {
  const src = fs.readFileSync(
    path.join(__dirname, '..', 'useKeyboard.ts'),
    'utf-8',
  );

  it('routes Ctrl+T through the shared terminal-surface helper', () => {
    const start = src.indexOf('newSurface: () => {');
    expect(start, 'newSurface action not found').toBeGreaterThan(-1);
    const shortcut = src.slice(start, src.indexOf('newWorkspace:', start));
    expect(shortcut).toContain('createTerminalSurface({');
    expect(shortcut).not.toContain('window.electronAPI.pty.create(');
  });
});

// The capture keydown handler lives inside useKeyboard's effect closure (it
// touches `window` / the live store and can't be invoked under node-env vitest),
// so we assert the suppression structurally — the same fs-read approach the
// SettingsPanel inspect suite uses for handleClose. The guard must (1) be the
// very first statement in the handler, BEFORE prefix mode is read, and (2)
// early-return so no shortcut branch runs.
describe('useKeyboard handler — inspect suppression (D-exclusive)', () => {
  const src = fs.readFileSync(
    path.join(__dirname, '..', 'useKeyboard.ts'),
    'utf-8',
  );

  /** Isolate the handler body between `const handler = (e: KeyboardEvent) => {`
   *  and the line that reads prefix mode, so assertions can't match elsewhere. */
  function handlerHead(): string {
    const start = src.indexOf('const handler = (e: KeyboardEvent) => {');
    expect(start, 'handler not found in useKeyboard.ts').toBeGreaterThan(-1);
    const prefixRead = src.indexOf('const prefixMode = store.getState().prefixMode;', start);
    expect(prefixRead, 'prefix-mode read not found').toBeGreaterThan(start);
    return src.slice(start, prefixRead);
  }

  it('early-returns from the handler while inspect mode is active', () => {
    const head = handlerHead();
    expect(head).toContain('if (store.getState().inspectModeActive) return;');
  });

  it('places the inspect guard BEFORE prefix mode is read (suppresses prefix too)', () => {
    const guard = src.indexOf('if (store.getState().inspectModeActive) return;');
    const prefixRead = src.indexOf('const prefixMode = store.getState().prefixMode;');
    expect(guard).toBeGreaterThan(-1);
    expect(prefixRead).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(prefixRead);
  });

  it('does NOT special-case Escape in the guard (ESC bubbles to the overlay)', () => {
    // The guard is a blanket early-return with no Escape branch — ESC stays
    // unconsumed so InspectOverlay's React onKeyDown handles exitInspect.
    const head = handlerHead();
    expect(head).not.toMatch(/Escape/);
  });
});

// ─── Terminal font zoom (#171) ──────────────────────────────────────────────

describe('clampFontSize', () => {
  it('passes through values inside the [8, 24] range', () => {
    expect(clampFontSize(14)).toBe(14);
    expect(clampFontSize(8)).toBe(8);
    expect(clampFontSize(24)).toBe(24);
  });

  it('clamps below the minimum up to 8', () => {
    expect(clampFontSize(7)).toBe(8);
    expect(clampFontSize(-5)).toBe(8);
    expect(clampFontSize(0)).toBe(8);
  });

  it('clamps above the maximum down to 24', () => {
    expect(clampFontSize(25)).toBe(24);
    expect(clampFontSize(100)).toBe(24);
  });
});

describe('useKeyboard handler — zoom shortcuts (#171)', () => {
  const src = fs.readFileSync(
    path.join(__dirname, '..', 'useKeyboard.ts'),
    'utf-8',
  );

  it('zoom range constants stay aligned with the Settings slider + store default', () => {
    expect(src).toContain('const FONT_SIZE_MIN = 8;');
    expect(src).toContain('const FONT_SIZE_MAX = 24;');
    expect(src).toContain('const FONT_SIZE_DEFAULT = 14;');
  });

  // #1455 — which keys zoom is a keymap question now, answered by the one
  // resolver; these pin that every spelling the old guards accepted still
  // resolves to the zoom actions.
  const zoomKey = (key: string, code: string, shiftKey = false) => resolveShortcut(
    { key, code, ctrlKey: true, metaKey: false, shiftKey, altKey: false },
    defaultBindings('win32'),
  );

  it('zoom in matches both e.key and physical e.code (IME-safe), incl. numpad', () => {
    expect(zoomKey('=', 'Equal')).toBe('zoomIn');
    expect(zoomKey('+', 'Equal', true)).toBe('zoomIn');
    expect(zoomKey('Process', 'Equal')).toBe('zoomIn');
    expect(zoomKey('+', 'NumpadAdd')).toBe('zoomIn');
  });

  it('zoom out matches Ctrl+- by key and Minus / NumpadSubtract by code', () => {
    expect(zoomKey('-', 'Minus')).toBe('zoomOut');
    expect(zoomKey('_', 'Minus', true)).toBe('zoomOut');
    expect(zoomKey('-', 'NumpadSubtract')).toBe('zoomOut');
  });

  it('reset zoom (Ctrl+0) restores FONT_SIZE_DEFAULT and excludes Shift', () => {
    expect(zoomKey('0', 'Digit0')).toBe('zoomReset');
    expect(zoomKey('Insert', 'Numpad0')).toBe('zoomReset');
    expect(zoomKey(')', 'Digit0', true)).toBeNull();
    expect(src).toContain('store.getState().setTerminalFontSize(FONT_SIZE_DEFAULT);');
  });

  it('Ctrl+0 is zoom reset, never a workspace jump', () => {
    expect(zoomKey('0', 'Digit0')).not.toMatch(/^workspace/);
  });

  it('zoom writes through setTerminalFontSize (runtime font effect, no re-create)', () => {
    expect(src).toContain('store.getState().setTerminalFontSize(next)');
  });
});

describe('useTerminal — zoom combos bubble past xterm (#171)', () => {
  const src = fs.readFileSync(
    path.join(__dirname, '..', 'useTerminal.ts'),
    'utf-8',
  );

  it('returns false (bubbles) for every resolved shortcut, zoom included', () => {
    // Without this, xterm would feed '=' / '-' / '0' to the PTY instead of
    // letting useKeyboard zoom. #1455: the pane gate asks the same resolver
    // useKeyboard dispatches with, so any key that resolves bubbles.
    expect(src).toContain('const shortcut = resolveShortcut(e, bindings);');
    expect(src).toMatch(/\} else if \(shortcut !== null\) \{\s*return false; \/\/ let DOM bubble to useKeyboard/);
  });
});

// ─── Prefix key → action lookup (#977 prefix+! dogfood report) ──────────────
//
// Reported: Ctrl+B then `!` did not stash. The dispatch is keyed on the
// CHARACTER (e.key), which is the only thing that can work for a map whose
// shifted half is written as '%', '"', '&', '?', ':', '{', 'K', '!'. These pin
// that: a Shift-reached binding must resolve exactly like an unshifted one, and
// `!` must not be special among them.

describe('resolvePrefixActionId', () => {
  const bindings = DEFAULT_PREFIX_CONFIG.bindings;

  it('resolves ! to stashPane, as a real Shift+1 press produces it', () => {
    // A Shift+1 keydown is { key: '!', code: 'Digit1', shiftKey: true }. The
    // lookup sees only `key`, so the modifier state cannot change the answer.
    expect(resolvePrefixActionId(bindings, '!')).toBe('stashPane');
  });

  it('treats ! exactly like every other shift-reached default', () => {
    // If `!` were somehow special, this is where it would show.
    expect(resolvePrefixActionId(bindings, '%')).toBe('splitHorizontal');
    expect(resolvePrefixActionId(bindings, '"')).toBe('splitVertical');
    expect(resolvePrefixActionId(bindings, '&')).toBe('killWorkspace');
    expect(resolvePrefixActionId(bindings, '?')).toBe('showCheatSheet');
    expect(resolvePrefixActionId(bindings, '{')).toBe('swapPanePrev');
    expect(resolvePrefixActionId(bindings, 'K')).toBe('movePaneUp');
  });

  it('never resolves a bare modifier — the user is mid-chord', () => {
    for (const key of ['Shift', 'Control', 'Alt', 'Meta']) {
      expect(resolvePrefixActionId(bindings, key)).toBeNull();
    }
  });

  it('under an input method (Hangul), a non-ASCII key resolves through its physical letter or digit', () => {
    expect(resolvePrefixActionId(bindings, 'ㅇ', 'KeyD')).toBe('hideWindow');
    expect(resolvePrefixActionId(bindings, 'Process', 'KeyC')).toBe('newWorkspace');
    // Shift+K under Hangul is still K's binding.
    expect(resolvePrefixActionId(bindings, 'ㅏ', 'KeyK', true)).toBe('movePaneUp');
    // A physical key with nothing bound stays unbound.
    expect(resolvePrefixActionId(bindings, 'ㅂ', 'KeyQ')).toBeNull();
  });

  it('a character typed with Option or AltGr never resolves through its physical key', () => {
    // macOS Option+x, Option+d, Option+c: before the Alt check these closed the pane, hid the window, opened a workspace.
    expect(resolvePrefixActionId(bindings, '≈', 'KeyX', false, true)).toBeNull();
    expect(resolvePrefixActionId(bindings, '∂', 'KeyD', false, true)).toBeNull();
    expect(resolvePrefixActionId(bindings, 'ç', 'KeyC', false, true)).toBeNull();
    // Polish AltGr+x.
    expect(resolvePrefixActionId(bindings, 'ź', 'KeyX', false, true)).toBeNull();
    // Hangul comes with no Alt: it still resolves.
    expect(resolvePrefixActionId(bindings, 'ㅇ', 'KeyD', false, false)).toBe('hideWindow');
  });

  it('an ASCII key keeps its own character: AZERTY\'s z on the W key is z, not w', () => {
    expect(resolvePrefixActionId(bindings, 'z', 'KeyW')).toBe('toggleZoom');
    // Its a on the Q key: `a` is bound to nothing, and KeyQ is not consulted.
    expect(resolvePrefixActionId({ ...bindings, q: 'closePane' }, 'a', 'KeyQ')).toBeNull();
  });

  it('does NOT resolve the physical code — bindings are characters', () => {
    // Matching on e.code would break every shifted binding and every non-US
    // layout: Shift+1 is Digit1, which is bound to nothing.
    expect(resolvePrefixActionId(bindings, 'Digit1')).toBeNull();
  });

  it('returns null for an unbound key', () => {
    expect(resolvePrefixActionId(bindings, 'q')).toBeNull();
  });

  it('honors a user rebind over the default', () => {
    expect(resolvePrefixActionId({ ...bindings, '!': 'toggleZoom' }, '!')).toBe('toggleZoom');
  });
});

describe('createPrefixActions — stashPane', () => {
  it('stashes the ACTIVE pane of the ACTIVE workspace', () => {
    const stashPane = vi.fn();
    const { deps, state } = makeMockDeps({ stashPane } as never);
    const actions = createPrefixActions(deps);

    actions[resolvePrefixActionId(DEFAULT_PREFIX_CONFIG.bindings, '!')!]();

    expect(stashPane).toHaveBeenCalledWith(state.workspaces[0].activePaneId, 'w1');
  });

  it('is a no-op with no active workspace rather than throwing', () => {
    const stashPane = vi.fn();
    const { deps } = makeMockDeps({ stashPane, activeWorkspaceId: 'gone' } as never);

    expect(() => createPrefixActions(deps).stashPane()).not.toThrow();
    expect(stashPane).not.toHaveBeenCalled();
  });
});
