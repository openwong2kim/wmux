// @vitest-environment jsdom
// A bot's work item as a card in its 1:1: its state word and mark, its one
// line, its pull request (a chip when one can be drawn, else in words), See
// the question while it waits on one, and Open in Work.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkItemView } from '../../../../shared/botWorkItem';
import BotsItemCard from '../BotsItemCard';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const t = (key: string, vars?: Record<string, string | number>) => (vars ? `${key}(${Object.values(vars).join('|')})` : key);

function item(p: Partial<WorkItemView> = {}): WorkItemView {
  return { n: 4, title: 'Fix the login bug', status: 'working', revision: 1, links: [], createdAt: 1_000, updatedAt: new Date(2026, 11, 22, 9, 5).getTime(), events: [], stale: false, ...p };
}

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const q = (sel: string) => host.querySelector<HTMLElement>(sel);

describe('BotsItemCard', () => {
  it('an item in progress: its state, title, note, when it changed and Open in Work', () => {
    const onOpen = vi.fn();
    act(() => root.render(<BotsItemCard item={item({ note: 'Reading the auth module' })} t={t} onOpen={onOpen} />));
    expect(q('[data-bots-item="4"]')?.dataset.itemStatus).toBe('working');
    expect(q('[data-bots-item-state]')?.textContent).toBe('botsPage.items.status.working');
    expect(q('[data-bots-item-title]')?.textContent).toBe('Fix the login bug');
    expect(q('[data-bots-item-line]')?.textContent).toBe('Reading the auth module');
    expect(q('[data-bots-item-updated]')?.textContent).toMatch(/^botsPage\.itemCard\.updated\(/);
    expect(q('[data-bots-item-ask]')).toBeNull();
    act(() => q('[data-bots-item-open]')!.click());
    expect(onOpen).toHaveBeenCalledWith(4);
  });

  it('changes in place: the same card reads Needs you, with See the question going to its card', () => {
    const onOpenAsk = vi.fn();
    act(() => root.render(<BotsItemCard item={item()} t={t} onOpen={() => undefined} onOpenAsk={onOpenAsk} />));
    act(() => root.render(<BotsItemCard item={item({ status: 'needs_you', revision: 2, links: [{ kind: 'ask', id: 'h-1', cardId: 'card-9' }] })} t={t} onOpen={() => undefined} onOpenAsk={onOpenAsk} />));
    expect(host.querySelectorAll('[data-bots-item]')).toHaveLength(1);
    expect(q('[data-bots-item-state]')?.className).toContain('--attention-text');
    act(() => q('[data-bots-item-ask]')!.click());
    expect(onOpenAsk).toHaveBeenCalledWith('card-9', 4);
  });

  it('a pull request: the chip when one can be drawn, else its number and state in words', () => {
    const links: WorkItemView['links'] = [{ kind: 'task', id: 'wtask-1', pr: { number: 12, state: 'merged' } }];
    act(() => root.render(<BotsItemCard item={item({ status: 'done', closedAt: 5_000, links })} t={t} onOpen={() => undefined} prChip={() => <a data-chip>#12</a>} />));
    expect(q('[data-bots-item-pr="12"] [data-chip]')).not.toBeNull();
    // The chip keeps the PR's state beside it.
    expect(q('[data-bots-item-pr="12"] [data-bots-item-pr-state]')?.textContent).toBe('· botsPage.items.pr.merged');
    act(() => root.render(<BotsItemCard item={item({ status: 'done', closedAt: 5_000, links })} t={t} onOpen={() => undefined} prChip={() => null} />));
    expect(q('[data-bots-item-pr="12"]')?.textContent).toBe('botsPage.items.link.pr(12|botsPage.items.pr.merged)');
  });

  it('a held worker\'s item reads Waiting and why', () => {
    act(() => root.render(<BotsItemCard item={item()} held={{ kind: 'provider' }} t={t} onOpen={() => undefined} />));
    expect(q('[data-bots-item-state]')?.textContent).toBe('botsPage.items.status.waiting');
    expect(q('[data-bots-item-held="provider"]')?.textContent).toBe('botsPage.items.waitProvider');
  });
});
