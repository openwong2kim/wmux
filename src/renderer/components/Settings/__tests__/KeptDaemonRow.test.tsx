// @vitest-environment jsdom
// @wmux-lane unit
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../../hooks/useT', () => ({ useT: () => (key: string, vars?: Record<string, string>) => (vars?.version ? `${key} ${vars.version}` : key) }));
import { KeptDaemonRow } from '../KeptDaemonRow';
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let container: HTMLDivElement;
let connected: () => void;
let gone: () => void;
const keptOlder = vi.fn();
const restartKept = vi.fn();

beforeEach(() => {
  vi.resetAllMocks();
  restartKept.mockResolvedValue(true);
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
    daemon: { keptOlder, restartKept, onConnected: (cb: () => void) => { connected = cb; return () => undefined; }, onDisconnected: (cb: () => void) => { gone = cb; return () => undefined; } },
  } });
  container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); });
const render = async () => { await act(async () => root.render(<KeptDaemonRow />)); };
const click = async (selector: string) => {
  const el = document.querySelector<HTMLElement>(selector);
  if (!el) throw new Error(`missing ${selector}`);
  await act(async () => el.click());
};

describe('the kept older daemon in Settings', () => {
  it('shows nothing when the daemon is this version\'s own', async () => {
    keptOlder.mockResolvedValue(null);
    await render();
    expect(container.innerHTML).toBe('');
  });

  it('names the version, and restarts only after the confirmation', async () => {
    keptOlder.mockResolvedValue({ version: '4.21.0' });
    await render();
    expect(container.textContent).toContain('4.21.0');
    await click('[data-kept-daemon-restart]');
    expect(restartKept).not.toHaveBeenCalled();
    await click('[data-kept-daemon-confirm]');
    expect(restartKept).toHaveBeenCalledTimes(1);
  });

  it('goes away with its confirmation when the daemon is gone', async () => {
    keptOlder.mockResolvedValue({ version: '4.21.0' });
    await render();
    await click('[data-kept-daemon-restart]');
    await act(async () => gone());
    expect(container.innerHTML).toBe('');
    expect(document.querySelector('[data-kept-daemon-confirm]')).toBeNull();
    await act(async () => connected());
    expect(container.textContent).toContain('4.21.0');
  });

  it('asks again when there was nothing to restart', async () => {
    keptOlder.mockResolvedValueOnce({ version: '4.21.0' }).mockResolvedValue(null);
    restartKept.mockResolvedValue(false);
    await render();
    await click('[data-kept-daemon-restart]');
    await click('[data-kept-daemon-confirm]');
    expect(container.innerHTML).toBe('');
  });

  it('goes away once this version\'s own daemon has connected', async () => {
    keptOlder.mockResolvedValueOnce({ version: '4.21.0' }).mockResolvedValue(null);
    await render();
    await act(async () => connected());
    expect(container.innerHTML).toBe('');
  });
});
