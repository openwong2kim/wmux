// @vitest-environment jsdom
//
// A card opened from a pane's header stands on the page, not in its pane. When
// that is hidden (another workspace, a zoomed neighbour), the card goes too.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createRef, type ReactElement, type RefObject } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { useStore } from '../../../stores';
import type { BringBackPair } from '../../../utils/continueInAgent';
import { AgentStallCard } from '../AgentStallChip';
import BringBackCard from '../BringBackCard';
import { HandCard } from '../HandChip';
import { PaneTreePausedCard } from '../PaneTreePausedChip';
import { SiblingCollisionCard } from '../SiblingCollisionChip';
import UsageLimitCard from '../UsageLimitCard';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const HOUR = 3_600_000;
const anchor = { top: 8, bottom: 28, left: 600, right: 700 };
type Shared = { anchor: typeof anchor; triggerRef: RefObject<HTMLElement | null>; onClose: () => void };
const pair = { source: { id: 's1', ptyId: 'p1', title: 'One', handoff: { resetsAt: Date.now() + HOUR } }, other: { id: 's2', ptyId: 'p2', title: 'Two' } } as unknown as BringBackPair;

const CARDS: Array<[string, (shared: Shared) => ReactElement]> = [
  ['usage limit', (s) => <UsageLimitCard {...s} ptyId="p1" workspaceId="w" paneId="pane" now={Date.now()} accountItems={[]} />],
  ['bring back', (s) => <BringBackCard {...s} pair={pair} />],
  ['quiet agent', (s) => <AgentStallCard {...s} ptyId="p1" minutes={12} compactions={0} />],
  ['handed pane', (s) => <HandCard {...s} bot={null} pane={{ ptyId: 'p1', level: 'watch' } as never} grant={{ grantId: 'g', botId: 'b', workspaceId: 'w', createdAt: 0, until: Date.now() + HOUR, log: [], panes: [] }} />],
  ['same files', (s) => <SiblingCollisionCard {...s} workspaceId="w" paneId="pane" collision={{ worktreePath: '/a', peers: [], siblings: [] } as never} />],
  ['paused pane', (s) => <PaneTreePausedCard {...s} ptyId="p1" info={{ by: 'user', at: Date.now(), processes: 2, bytes: 1 } as never} />],
];

let host: HTMLDivElement;
let trigger: HTMLButtonElement;
let root: Root;
let resized: Array<() => void>;

beforeEach(() => {
  resized = [];
  vi.stubGlobal('ResizeObserver', class {
    constructor(private cb: () => void) { resized.push(cb); }
    observe() { /* the test says when */ }
    unobserve() { /* unused */ }
    disconnect() { resized = resized.filter((cb) => cb !== this.cb); }
  });
  useStore.setState({ locale: 'en', usageLimits: { p1: { kind: 'session', hitAt: Date.now(), resetAt: Date.now() + HOUR } } } as never);
  host = document.body.appendChild(document.createElement('div'));
  trigger = document.body.appendChild(document.createElement('button'));
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); trigger.remove(); vi.unstubAllGlobals(); });

describe.each(CARDS)('the %s card of a pane header', (_name, card) => {
  const mount = () => {
    const onClose = vi.fn();
    const triggerRef = createRef<HTMLElement | null>() as RefObject<HTMLElement | null>;
    triggerRef.current = trigger;
    act(() => root.render(card({ anchor, triggerRef, onClose })));
    return onClose;
  };

  it('closes when its pane is hidden, not when its chip only changes its size', () => {
    const onClose = mount();
    trigger.getClientRects = () => [{}] as unknown as DOMRectList;
    act(() => resized.forEach((cb) => cb()));
    expect(onClose).not.toHaveBeenCalled();
    trigger.getClientRects = () => [] as unknown as DOMRectList;
    act(() => resized.forEach((cb) => cb()));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('closes on Escape, a click outside and a resize, not on its own chip', () => {
    const onClose = mount();
    act(() => { trigger.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); });
    expect(onClose).not.toHaveBeenCalled();
    act(() => { document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
    act(() => { document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); });
    act(() => { window.dispatchEvent(new Event('resize')); });
    expect(onClose).toHaveBeenCalledTimes(3);
  });
});
