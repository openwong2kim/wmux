// @vitest-environment jsdom
//
// The + menu's Custom section: the custom agents main offers in the pickers,
// read again when the menu opens. One that cannot start (removed, or the list
// unreadable) is shown disabled with the reason on hover; with none offered
// the section is not there at all.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import PresetPicker from '../PresetPicker';
import { useStore } from '../../../stores';
import type { CustomAgentPickerEntry } from '../../../../shared/customAgents';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

async function render(pickers: CustomAgentPickerEntry[], previous: CustomAgentPickerEntry[] = []): Promise<void> {
  useStore.setState({ customAgentPickers: previous });
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    fanout: { getCustomAgentApprovals: vi.fn(async () => ({ states: {}, persistent: true, pickers, unreadable: false })) },
    remote: { hostsList: vi.fn(async () => []) },
  };
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(createElement(PresetPicker, { onClose: vi.fn() }));
  });
  await act(async () => { await Promise.resolve(); });
}

beforeEach(() => {
  localStorage.clear();
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('the + menu Custom section', () => {
  it('lists the offered custom agents; a removed one is disabled with the reason', async () => {
    await render([{ stem: 'tern', name: 'Tern', state: 'ready' }, { stem: 'wren', name: 'Wren', state: 'ask' }],
      [{ stem: 'kite', name: 'Kite', state: 'ready' }]);
    expect(container.querySelector('[data-testid="preset-custom-group"]')?.textContent).toBe('Custom');
    const row = (stem: string) => container.querySelector<HTMLButtonElement>(`[data-custom-agent="${stem}"]`);
    expect(row('tern')?.disabled).toBe(false);
    expect(row('wren')?.disabled).toBe(false);
    expect(row('wren')?.textContent).toContain('asks first');
    // Offered earlier this session, gone now: kept, disabled, with why.
    expect(row('kite')?.disabled).toBe(true);
    expect(row('kite')?.getAttribute('data-state')).toBe('removed');
    expect(row('kite')?.title).toMatch(/removed/);
  });

  it('shows no section when nothing is offered', async () => {
    await render([]);
    expect(container.querySelector('[data-testid="preset-custom-group"]')).toBeNull();
    expect(container.querySelector('[data-custom-agent]')).toBeNull();
  });
});
