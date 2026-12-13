// @vitest-environment jsdom
//
// The fan-out dialog lists the custom agents offered in the pickers, but none
// can be chosen there: a fan-out runs one from a preset row only.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import FanOutDialog from '../FanOutDialog';
import { useStore } from '../../../stores';

let container: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  localStorage.clear();
  useStore.setState({ toasts: [], customAgentPickers: [] });
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    fanout: {
      start: vi.fn(),
      getCustomAgentApprovals: vi.fn(async () => ({ states: {}, persistent: true, unreadable: false, pickers: [{ stem: 'tern', name: 'Tern', state: 'ready' }] })),
    },
  };
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(createElement(FanOutDialog, { onClose: vi.fn(), workspaceId: 'ws-1' }));
  });
  await act(async () => { await Promise.resolve(); });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('FanOutDialog and custom agents', () => {
  it('lists an offered custom agent as unavailable, with the reason', () => {
    const line = container.querySelector('[data-testid="fanout-custom-agents"]');
    expect(line?.textContent).toContain('Tern');
    expect(line?.textContent).toContain('from a preset row only');
    const entry = line?.querySelector('[data-custom-agent="tern"]');
    expect(entry?.getAttribute('aria-disabled')).toBe('true');
    expect(entry?.getAttribute('title')).toMatch(/preset row only/);
    // Not an option of anything the dialog submits.
    expect(container.querySelector('option[value="tern"]')).toBeNull();
  });

  it('a removed entry says why, then the fan-out rule', async () => {
    await act(async () => {
      useStore.setState({ customAgentPickers: [{ stem: 'kite', name: 'Kite', state: 'removed' }] });
    });
    // The refresh on open keeps Kite (shown before) as removed beside Tern.
    const kite = container.querySelector('[data-custom-agent="kite"]');
    expect(kite?.getAttribute('title')).toMatch(/removed in Settings.*preset row only/);
  });
});
