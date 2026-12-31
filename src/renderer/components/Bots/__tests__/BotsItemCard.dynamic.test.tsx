// @vitest-environment jsdom
// A bot's work items in its 1:1, a row each in one list: its state word, its
// one line, its pull request (a chip when one can be drawn, else in words),
// See the question while it waits on one; the row opens it in Work.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkItemView } from '../../../../shared/botWorkItem';
import BotsItemCard, { BotsItemList } from '../BotsItemCard';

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
  it('an item in progress: its state, title, note, when it changed, and the row opens it', () => {
    const onOpen = vi.fn();
    act(() => root.render(<BotsItemCard item={item({ note: 'Reading the auth module' })} t={t} onOpen={onOpen} />));
    expect(q('[data-bots-item="4"]')?.dataset.itemStatus).toBe('working');
    expect(q('[data-bots-item-state]')?.textContent).toBe('botsPage.items.status.working');
    expect(q('[data-bots-item-title]')?.textContent).toBe('Fix the login bug');
    expect(q('[data-bots-item-line]')?.textContent).toBe('Reading the auth module');
    expect(q('[data-bots-item-open]')?.title).toMatch(/^Fix the login bug · botsPage\.itemCard\.updated\(/);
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

  it('Planned goes unsaid beside a note, but not for a screen reader', () => {
    act(() => root.render(<BotsItemCard item={item({ status: 'planned', note: 'by Friday' })} t={t} onOpen={() => undefined} />));
    expect(q('[data-bots-item-state]')?.className).toBe('sr-only');
    act(() => root.render(<BotsItemCard item={item({ status: 'planned' })} t={t} onOpen={() => undefined} />));
    expect(q('[data-bots-item-state]')?.className).toBe('');
  });

  it('neighbouring items are one card with how many and See all', () => {
    const onAll = vi.fn();
    const onOpen = vi.fn();
    act(() => root.render(<BotsItemList items={[item(), item({ n: 5, title: 'Tidy the table' })]} t={t} heldOf={(n) => (n === 5 ? { kind: 'provider' } : undefined)} onAll={onAll} onOpen={onOpen} />));
    expect(host.querySelectorAll('section')).toHaveLength(1);
    expect(q('section')?.getAttribute('aria-label')).toBe('botsPage.itemCard.count(2)');
    expect(q('[data-bots-item="5"]')?.dataset.itemStatus).toBe('waiting');
    act(() => q('[data-bots-items-all]')!.click());
    act(() => q('[data-bots-item-open="5"]')!.click());
    expect([onAll.mock.calls.length, onOpen.mock.calls]).toEqual([1, [[5]]]);
  });

  it('a held worker\'s item reads Waiting and why', () => {
    act(() => root.render(<BotsItemCard item={item()} held={{ kind: 'provider' }} t={t} onOpen={() => undefined} />));
    expect(q('[data-bots-item-state]')?.textContent).toBe('botsPage.items.status.waiting');
    expect(q('[data-bots-item-held="provider"]')?.textContent).toBe('botsPage.items.waitProvider');
  });
});
