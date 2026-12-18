// @vitest-environment jsdom
//
// The Inbox hands Fleet one approval to open on (fleetFocusApprovalKey): the
// approvals tab selects that browser help row or focuses that Plan card, then
// clears the key. A key that matches nothing lapses without moving the
// selection, so Enter can never approve an unrelated row.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import FleetView from '../FleetView';
import { useStore } from '../../../stores';
import { helpApprovalKey, planApprovalKey, parseApprovalFocusKey } from '../approvalFocusKey';
import type { PlanApprovalView } from '../../../../shared/planApproval';

const act = React.act;
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const plan: PlanApprovalView = {
  id: 'plan-7', sessionId: 'pty-9', workspaceId: 'ws-1', agent: 'Claude Code', summary: 'Refactor the parser',
  actions: [], answered: false, stopped: false, createdAt: 1,
};

let container: HTMLDivElement;
let root: Root;
let plans: PlanApprovalView[];
let planChanged: (() => void) | null;
let helpResolve: ReturnType<typeof vi.fn>;

function help(requestId: string, prompt: string) {
  return { requestId, workspaceId: 'ws-1', surfaceId: `s-${requestId}`, prompt, deadlineAt: Date.now() + 60_000 };
}

function mount(): void {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => { root.render(React.createElement(FleetView)); });
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  });
}

/** Enter on whatever holds focus must answer nothing. */
function enterAnswersNothing(): void {
  const before = useStore.getState().browserHelpOrder;
  const target = document.activeElement ?? document.body;
  act(() => { target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); });
  expect(useStore.getState().browserHelpOrder).toEqual(before);
  expect(helpResolve).not.toHaveBeenCalled();
}

function rows(): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>('[data-inbox-row]'));
}

beforeEach(() => {
  plans = [];
  planChanged = null;
  helpResolve = vi.fn(async () => undefined);
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    browserHelp: { resolve: helpResolve },
    planApprovals: {
      list: vi.fn(async () => plans),
      onChanged: vi.fn((cb: () => void) => { planChanged = cb; return () => { planChanged = null; }; }),
    },
  };
  act(() => {
    useStore.setState({
      ...useStore.getInitialState(),
      locale: 'en',
      fleetActiveTab: 'approvals',
      browserHelpRequests: { r1: help('r1', 'Sign in to the dashboard'), r2: help('r2', 'Solve the captcha') },
      browserHelpOrder: ['r1', 'r2'],
    });
  });
});

afterEach(() => {
  vi.useRealTimers();
  try { act(() => root.unmount()); } catch { /* already gone */ }
  container?.remove();
  document.body.innerHTML = '';
});

describe('approvalFocusKey', () => {
  it('round-trips both kinds and refuses other shapes', () => {
    expect(parseApprovalFocusKey(helpApprovalKey('r1'))).toEqual({ kind: 'help', id: 'r1' });
    expect(parseApprovalFocusKey(planApprovalKey('p:1'))).toEqual({ kind: 'plan', id: 'p:1' });
    expect(parseApprovalFocusKey('approval:help:')).toBeNull();
    expect(parseApprovalFocusKey('a2a:task-1')).toBeNull();
  });
});

describe('FleetView — focus handoff to one approval', () => {
  it('a browser help key selects and focuses that row, then clears', async () => {
    act(() => useStore.getState().setFleetFocusApprovalKey(helpApprovalKey('r2')));
    mount();
    await flush();
    expect(rows()[1].getAttribute('aria-selected')).toBe('true');
    expect(rows()[0].getAttribute('aria-selected')).toBe('false');
    expect(document.activeElement).toBe(rows()[1]);
    expect(useStore.getState().fleetFocusApprovalKey).toBeNull();
  });

  it('a plan key waits for the plan list, then focuses that Plan card and clears', async () => {
    act(() => useStore.getState().setFleetFocusApprovalKey(planApprovalKey('plan-7')));
    mount();
    await flush();
    // Not listed yet: the key waits, and no inbox row holds focus meanwhile.
    expect(useStore.getState().fleetFocusApprovalKey).toBe(planApprovalKey('plan-7'));
    expect(document.activeElement?.hasAttribute('data-inbox-row')).toBe(false);
    enterAnswersNothing();
    plans = [plan];
    await act(async () => { planChanged?.(); });
    await flush();
    expect(document.activeElement?.getAttribute('data-plan-session')).toBe('pty-9');
    expect(useStore.getState().fleetFocusApprovalKey).toBeNull();
    // The inbox selection did not move (row 0 keeps the tab stop), and Enter
    // on the card answers no row.
    expect(rows()[0].getAttribute('tabindex')).toBe('0');
    enterAnswersNothing();
  });

  it('Fleet already open on its list: the key and the tab switch together land on the Plan card', async () => {
    plans = [plan];
    act(() => useStore.setState({ fleetActiveTab: 'fleet' }));
    mount();
    await flush();
    act(() => {
      useStore.getState().setFleetFocusApprovalKey(planApprovalKey('plan-7'));
      useStore.getState().setFleetActiveTab('approvals');
    });
    await flush();
    await flush();
    expect(document.activeElement?.getAttribute('data-plan-session')).toBe('pty-9');
    expect(useStore.getState().fleetFocusApprovalKey).toBeNull();
  });

  it('while the handoff\'s Plan card holds focus, no approvals row is drawn as selected', async () => {
    act(() => useStore.getState().setFleetFocusApprovalKey(planApprovalKey('plan-7')));
    mount();
    await flush();
    plans = [plan];
    await act(async () => { planChanged?.(); });
    await flush();
    expect(document.activeElement?.getAttribute('data-plan-id')).toBe('plan-7');
    expect(rows().map((row) => row.getAttribute('aria-selected'))).toEqual(['false', 'false']);
    // The first row keeps the tab stop, and looks selected again once it has focus.
    expect(rows()[0].getAttribute('tabindex')).toBe('0');
    act(() => rows()[0].focus());
    expect(rows()[0].getAttribute('aria-selected')).toBe('true');
    // Back on the card, then the plan is answered elsewhere: the selection shows again.
    act(() => container.querySelector<HTMLElement>('[data-plan-id="plan-7"]')!.focus());
    expect(rows()[0].getAttribute('aria-selected')).toBe('false');
    plans = [];
    await act(async () => { planChanged?.(); });
    await flush();
    expect(rows()[0].getAttribute('aria-selected')).toBe('true');
  });

  it('focus leaving the panel, or the tab closing and reopening, shows the selection again', async () => {
    plans = [plan];
    mount();
    await flush();
    const card = (): HTMLElement => container.querySelector<HTMLElement>('[data-plan-id="plan-7"]')!;
    act(() => card().focus());
    expect(rows()[0].getAttribute('aria-selected')).toBe('false');
    // Focus moves outside the panel (as to the Approvals summary chip).
    const outside = document.createElement('button');
    document.body.appendChild(outside);
    act(() => outside.focus());
    expect(rows()[0].getAttribute('aria-selected')).toBe('true');
    // Close and reopen the tab with the card focused.
    act(() => card().focus());
    act(() => useStore.getState().setFleetActiveTab('fleet'));
    act(() => useStore.getState().setFleetActiveTab('approvals'));
    await flush();
    expect(rows()[0].getAttribute('aria-selected')).toBe('true');
  });

  it('a key that matches nothing lapses and leaves the selection on the first row', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    act(() => useStore.getState().setFleetFocusApprovalKey(helpApprovalKey('gone')));
    mount();
    await flush();
    expect(rows()[0].getAttribute('aria-selected')).toBe('true');
    expect(useStore.getState().fleetFocusApprovalKey).toBe(helpApprovalKey('gone'));
    expect(document.activeElement?.hasAttribute('data-inbox-row')).toBe(false);
    enterAnswersNothing();
    act(() => { vi.advanceTimersByTime(5_000); });
    expect(useStore.getState().fleetFocusApprovalKey).toBeNull();
    await flush();
    expect(rows()[0].getAttribute('aria-selected')).toBe('true');
    expect(rows()[1].getAttribute('aria-selected')).toBe('false');
  });

  it('a key set while an approvals row holds focus takes focus off it until the item is listed', async () => {
    mount();
    await flush();
    expect(document.activeElement).toBe(rows()[0]);
    act(() => useStore.getState().setFleetFocusApprovalKey(planApprovalKey('plan-7')));
    await flush();
    expect(document.activeElement?.hasAttribute('data-inbox-row')).toBe(false);
    enterAnswersNothing();
    // Even a row focused by hand answers nothing while the jump is pending.
    act(() => rows()[0].focus());
    enterAnswersNothing();
    act(() => { rows()[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true })); });
    expect(useStore.getState().browserHelpOrder).toEqual(['r1', 'r2']);
  });

  it('waits for the approvals tab before consuming the key', async () => {
    act(() => useStore.setState({ fleetActiveTab: 'fleet' }));
    act(() => useStore.getState().setFleetFocusApprovalKey(helpApprovalKey('r2')));
    mount();
    await flush();
    expect(useStore.getState().fleetFocusApprovalKey).toBe(helpApprovalKey('r2'));
    act(() => useStore.getState().setFleetActiveTab('approvals'));
    await flush();
    expect(rows()[1].getAttribute('aria-selected')).toBe('true');
    expect(useStore.getState().fleetFocusApprovalKey).toBeNull();
  });
});
