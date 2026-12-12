// @vitest-environment jsdom
//
// Which visible panes the hook caps to the shared unfocused redraw tick: not
// the focused pane, nor one under the pointer, nor one with a selection, nor
// one typed into within the last second. Mounts the REAL useTerminal against a
// real xterm and the real scheduler under jsdom; the cap is slowed to a tick
// far in the future so a capped write is observable as still queued.

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { installCanvas2dStub } from '../../../test-utils/canvas2dStub';
import { act, useRef, type MutableRefObject } from 'react';
import type { Terminal } from '@xterm/xterm';
import { createRoot, type Root } from 'react-dom/client';
import { FitAddon } from '@xterm/addon-fit';
import {
  getQueuedCharCount,
  isTerminalOutputCapped,
  __setUnfocusedRedrawCapHzForTests,
} from '../../terminal/terminalOutputScheduler';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('@xterm/addon-webgl', () => ({
  WebglAddon: class { constructor() { throw new Error('no WebGL in jsdom'); } },
}));

const unsub = () => () => undefined;
let emitData: ((ptyId: string, data: string, replay?: boolean) => void) | null = null;

beforeAll(() => {
  installCanvas2dStub();
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      platform: 'linux',
      windowsBuildNumber: null,
      pty: {
        onData: (cb: typeof emitData) => { emitData = cb; return () => undefined; },
        onFlushComplete: unsub, onExit: unsub, onRestarted: unsub,
        resize: vi.fn(async () => undefined),
        reconnect: vi.fn(async () => ({ success: true })),
        setViewerVisibility: vi.fn(),
        write: vi.fn(async () => undefined),
        list: vi.fn(async () => []),
      },
      daemon: { onConnected: unsub },
      shell: { openPath: vi.fn(async () => ({ ok: true })) },
    },
  });
  Object.defineProperty(window, 'clipboardAPI', {
    configurable: true,
    value: { writeText: vi.fn(async () => undefined), readText: vi.fn(async () => '') },
  });
  window.matchMedia ??= ((q: string) => ({
    matches: false, media: q, onchange: null,
    addEventListener: () => undefined, removeEventListener: () => undefined,
    addListener: () => undefined, removeListener: () => undefined, dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
  globalThis.ResizeObserver ??= class { observe() { /* inert */ } unobserve() { /* inert */ } disconnect() { /* inert */ } } as unknown as typeof ResizeObserver;
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => 800 });
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => 800 });
  (document as unknown as { fonts: unknown }).fonts ??= {
    ready: Promise.resolve(),
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  };
  vi.spyOn(FitAddon.prototype, 'proposeDimensions').mockReturnValue({ cols: 40, rows: 12 });
  // One tick every 1000 s: capped output stays queued for the whole test.
  __setUnfocusedRedrawCapHzForTests(0.001);
});

afterAll(() => {
  __setUnfocusedRedrawCapHzForTests(null);
  vi.restoreAllMocks();
});

let root: Root | null = null;
let host: HTMLDivElement | null = null;
let termRef: MutableRefObject<Terminal | null> | null = null;
let paneEl: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  termRef = null;
  paneEl = null;
});

async function mount(ptyId: string, isFocused: boolean | undefined): Promise<(focused: boolean) => Promise<void>> {
  const { useTerminal } = await import('../useTerminal');
  function Harness({ focused }: { focused: boolean | undefined }) {
    const ref = useRef<HTMLDivElement>(null);
    termRef = useTerminal(ref, { ptyId, isVisible: true, isFocused: focused }).terminal;
    return <div ref={(el) => { ref.current = el; paneEl = el; }} />;
  }
  host = document.createElement('div');
  document.body.appendChild(host);
  const r = createRoot(host);
  root = r;
  await act(async () => { r.render(<Harness focused={isFocused} />); });
  await act(async () => { await vi.waitFor(() => expect(termRef?.current?.cols).toBe(40), { timeout: 10_000 }); });
  return async (focused) => {
    await act(async () => { r.render(<Harness focused={focused} />); });
  };
}

function term(): Terminal {
  const t = termRef?.current;
  if (!t) throw new Error('no terminal');
  return t;
}

/** Emit output and report whether the scheduler holds it for the tick. */
async function emitIsCapped(ptyId: string, data: string): Promise<boolean> {
  emitData?.(ptyId, data, false);
  const held = isTerminalOutputCapped(term());
  // Whatever is not capped reaches xterm within a few tasks.
  if (!held) await act(async () => { await vi.waitFor(() => expect(getQueuedCharCount(term())).toBe(0), { timeout: 5_000 }); });
  return held;
}

async function expectReleased(): Promise<void> {
  expect(isTerminalOutputCapped(term())).toBe(false);
  await act(async () => { await vi.waitFor(() => expect(getQueuedCharCount(term())).toBe(0), { timeout: 5_000 }); });
}

describe('useTerminal unfocused redraw cap', { timeout: 60_000 }, () => {
  it('never caps a terminal that does not opt in', async () => {
    await mount('p-optout', undefined);
    expect(await emitIsCapped('p-optout', 'hello')).toBe(false);
  });

  it('caps an unfocused visible pane and releases it when it gains focus', async () => {
    const setFocused = await mount('p-focus', false);
    expect(await emitIsCapped('p-focus', 'one')).toBe(true);
    await setFocused(true);
    await expectReleased();
    expect(await emitIsCapped('p-focus', 'two')).toBe(false);
    await setFocused(false);
    expect(await emitIsCapped('p-focus', 'three')).toBe(true);
  });

  it('does not cap the pane under the pointer', async () => {
    await mount('p-hover', false);
    expect(await emitIsCapped('p-hover', 'one')).toBe(true);
    paneEl?.dispatchEvent(new Event('pointerenter'));
    await expectReleased();
    expect(await emitIsCapped('p-hover', 'two')).toBe(false);
    paneEl?.dispatchEvent(new Event('pointerleave'));
    expect(await emitIsCapped('p-hover', 'three')).toBe(true);
  });

  it('does not cap a pane with a selection', async () => {
    await mount('p-select', false);
    expect(await emitIsCapped('p-select', 'selectable text')).toBe(true);
    act(() => term().select(0, 0, 5));
    await expectReleased();
    expect(await emitIsCapped('p-select', ' more')).toBe(false);
    act(() => term().clearSelection());
    expect(await emitIsCapped('p-select', ' again')).toBe(true);
  });

  it('does not cap the pane holding DOM focus', async () => {
    await mount('p-dom', false);
    expect(await emitIsCapped('p-dom', 'one')).toBe(true);
    act(() => term().focus());
    await expectReleased();
    expect(await emitIsCapped('p-dom', 'two')).toBe(false);
  });

  it('does not cap a pane typed into within the last second', async () => {
    await mount('p-input', false);
    expect(await emitIsCapped('p-input', 'one')).toBe(true);
    // A real keystroke through xterm's onData wiring.
    act(() => term().input('x', true));
    await expectReleased();
    expect(await emitIsCapped('p-input', 'echo')).toBe(false);
  });
});
