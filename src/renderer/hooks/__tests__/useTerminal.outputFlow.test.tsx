// @vitest-environment jsdom
//
// What the renderer tells main about live output (outputFlow.ts), from the REAL
// useTerminal on a real xterm: a pane on screen acknowledges what it parsed, a
// pane off screen, a hidden window and a replay hold nothing back.

import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { installCanvas2dStub } from '../../../test-utils/canvas2dStub';
import { act, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import { setDaemonModeActive } from '../../daemon/daemonMode';
import { deliberateSleep } from '../../../test-utils/waitFor';
import { OUTPUT_ACK_CHARS } from '../../terminal/outputFlow';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('@xterm/addon-webgl', () => ({
  WebglAddon: class { constructor() { throw new Error('no WebGL in jsdom'); } },
}));

const unsub = () => () => undefined;
let emitData: ((ptyId: string, data: string, replay?: boolean) => void) | null = null;
let acked: Record<string, number> = {};
let layoutSize = 800;
let docState: DocumentVisibilityState = 'visible';

let useTerminal: typeof import('../useTerminal').useTerminal;
beforeAll(async () => {
  installCanvas2dStub();
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => docState });
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      platform: 'linux',
      windowsBuildNumber: null,
      pty: {
        onData: (cb: typeof emitData) => { emitData = cb; return () => undefined; },
        ackOutput: (id: string, chars: number) => { acked[id] = (acked[id] ?? 0) + chars; },
        onFlushComplete: unsub,
        onExit: unsub,
        onRestarted: unsub,
        resize: vi.fn(async () => undefined),
        reconnect: vi.fn(async () => ({ success: true })),
        resync: vi.fn(async () => ({ success: true, mode: 'snapshot' })),
        setViewerVisibility: vi.fn(),
        write: vi.fn(async () => undefined),
        list: vi.fn(async () => []),
      },
      daemon: { onConnected: unsub },
      scrollback: { load: vi.fn(async () => ''), save: vi.fn(async () => undefined) },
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
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get: () => layoutSize });
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get: () => layoutSize });
  (document as unknown as { fonts: unknown }).fonts ??= {
    ready: Promise.resolve(), addEventListener: () => undefined, removeEventListener: () => undefined,
  };
  // Here, so a slow first import is not on the first test's clock.
  ({ useTerminal } = await import('../useTerminal'));
}, 60_000);

let root: Root | null = null;
let host: HTMLDivElement | null = null;
let show: (visible: boolean) => Promise<void> = async () => undefined;

beforeEach(() => {
  layoutSize = 800;
  docState = 'visible';
  acked = {};
  vi.spyOn(FitAddon.prototype, 'proposeDimensions').mockReturnValue({ cols: 80, rows: 24 });
  setDaemonModeActive(true);
});
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  vi.restoreAllMocks();
  setDaemonModeActive(false);
});

const settle = (ms = 50) => act(async () => { await deliberateSleep(ms, 'lets xterm parse under act; nothing polled'); });

async function mount(ptyId: string, visible = true): Promise<void> {
  function Harness({ shown }: { shown: boolean }) {
    const ref = useRef<HTMLDivElement>(null);
    useTerminal(ref, { ptyId, isVisible: shown });
    return <div ref={ref} />;
  }
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  show = async (v) => {
    layoutSize = v ? 800 : 0;
    await act(async () => { root!.render(<Harness shown={v} />); });
    await settle();
  };
  await show(visible);
}

const BLOCK = `${'x'.repeat(78)}\r\n`.repeat(Math.ceil((OUTPUT_ACK_CHARS * 2) / 80));
/** xterm that never parses: what it was given stays its backlog. */
const stopParsing = () => vi.spyOn(Terminal.prototype, 'write').mockImplementation(() => undefined);

describe('useTerminal output acknowledgements', () => {
  it('a pane on screen acknowledges once its terminal parsed, and all of it', async () => {
    await mount('flow-seen');
    emitData!('flow-seen', BLOCK);
    expect(acked['flow-seen'] ?? 0).toBe(0);
    await settle(400);
    // All but the remainder that waits for the next acknowledgement.
    expect(acked['flow-seen']).toBeGreaterThan(BLOCK.length - OUTPUT_ACK_CHARS);
    expect(acked['flow-seen']).toBeLessThanOrEqual(BLOCK.length);
  });

  it('a pane whose terminal does not keep up acknowledges nothing, until it goes off screen', async () => {
    await mount('flow-slow');
    stopParsing();
    emitData!('flow-slow', BLOCK);
    await settle(200);
    expect(acked['flow-slow'] ?? 0).toBe(0);
    await show(false);
    expect(acked['flow-slow']).toBe(BLOCK.length);
  });

  it('a hidden pane, and a pane no terminal shows, acknowledge on receipt', async () => {
    await mount('flow-hidden', false);
    stopParsing();
    emitData!('flow-hidden', BLOCK);
    emitData!('flow-nobody', BLOCK);
    expect(acked['flow-hidden']).toBe(BLOCK.length);
    expect(acked['flow-nobody']).toBe(BLOCK.length);
  });

  it('a window nobody sees holds nothing back', async () => {
    await mount('flow-window');
    stopParsing();
    emitData!('flow-window', BLOCK);
    expect(acked['flow-window'] ?? 0).toBe(0);
    docState = 'hidden';
    document.dispatchEvent(new Event('visibilitychange'));
    expect(acked['flow-window']).toBe(BLOCK.length);
    emitData!('flow-window', BLOCK);
    expect(acked['flow-window']).toBe(BLOCK.length * 2);
  });

  it('a replay is not counted', async () => {
    await mount('flow-replay');
    emitData!('flow-replay', BLOCK, true);
    await settle(300);
    expect(acked['flow-replay'] ?? 0).toBe(0);
  });
});
