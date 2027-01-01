// @vitest-environment jsdom
// Add and Edit in the Memory row: one editor in each list, the entry edited
// where it stands, and words that are never lost: not by a refusal, not by a
// list read again, not by an entry a bot changed meanwhile.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setFactoryBotPort, type FactoryBotPort, type FactoryBotRow } from '../../Room/factoryPorts';
import { entriesUsage, memoryLimit, type MemorySaveRequest, type MemorySaveResult, type MemoryTarget } from '../../../../shared/botMemory';
import type { BotMemoryHistoryPort } from '../BotMemoryHistory';
import { BotMemory, type BotMemoryPort } from '../BotMemory';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const t = (key: string, vars?: Record<string, string | number>) => (vars ? `${key}:${JSON.stringify(vars)}` : key);
const BOT = 'bot-0000000a';
const row = { bot: { id: BOT, name: 'Dev', engine: { kind: 'claude-sdk' } } } as unknown as FactoryBotRow;

let host: HTMLDivElement;
let root: Root;
const readers = new Set<() => void>();
/** A bot event: every view reads again. */
const reread = () => readers.forEach((cb) => cb());
let lists: Record<MemoryTarget, string[]>;
const onDraftChange = vi.fn<(waits: boolean) => void>();

const view = (target: MemoryTarget) => ({ target, entries: [...lists[target]], used: entriesUsage(lists[target]), limit: memoryLimit(target) });
/** Main's part: writes the entry, or answers as told. */
const save = vi.fn<(req: MemorySaveRequest) => Promise<MemorySaveResult>>();
const port: BotMemoryPort = {
  available: true,
  read: async () => ({ ok: true, memory: view('memory'), user: view('user'), people: view('people') }),
  remove: async () => ({ ok: true }),
  clear: async () => ({ ok: true }),
  save,
};

beforeEach(async () => {
  lists = { memory: ['Alpha.', 'Bravo.', 'Charlie.'], user: [], people: ['Jiyoon: designer'] };
  save.mockReset();
  save.mockImplementation(async ({ target, text, old }) => {
    lists[target] = old === undefined ? [...lists[target], text] : lists[target].map((e) => (e === old ? text : e));
    reread();
    return { ok: true, text };
  });
  onDraftChange.mockReset();
  setFactoryBotPort({ subscribe: (cb: () => void) => { readers.add(cb); return () => readers.delete(cb); } } as unknown as FactoryBotPort);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root.render(<BotMemory row={row} t={t} port={port} historyPort={{ available: false } as BotMemoryHistoryPort} onDraftChange={onDraftChange} />));
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  setFactoryBotPort(null);
});

const $ = <E extends HTMLElement = HTMLElement>(id: string) => host.querySelector<E>(`[data-testid="${id}"]`);
const click = (id: string) => act(async () => $(id)?.click());
const draft = (target: MemoryTarget = 'memory') => $<HTMLTextAreaElement>(`bot-memory-draft-${target}`);
const type = (text: string, target: MemoryTarget = 'memory') => act(async () => {
  const el = draft(target);
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(el, text);
  el?.dispatchEvent(new Event('input', { bubbles: true }));
});
/** Each line of a list, the editor as what it holds. */
const lines = (target: MemoryTarget = 'memory') => [...host.querySelectorAll(`[data-bot-memory-store="${target}"] li`)].map((li) => li.querySelector('textarea')?.value ?? li.querySelector('span')?.textContent);

describe('Add and Edit', () => {
  it('adds under the list and edits in place, then gives the focus back', async () => {
    await click('bot-memory-add-people');
    expect(document.activeElement).toBe(draft('people'));
    await type('Minsu: runs the shop', 'people');
    await click('bot-memory-save-people');
    expect(save).toHaveBeenLastCalledWith({ botId: BOT, target: 'people', text: 'Minsu: runs the shop' });
    expect(lines('people')).toEqual(['Jiyoon: designer', 'Minsu: runs the shop']);
    expect(document.activeElement).toBe($('bot-memory-add-people'));

    await click('bot-memory-edit-memory-1');
    expect(lines()).toEqual(['Alpha.', 'Bravo.', 'Charlie.']);
    expect($('bot-memory-edit-memory-0')).toBeNull();
    await type('Bravo, put right.');
    await click('bot-memory-save-memory');
    expect(save).toHaveBeenLastCalledWith({ botId: BOT, target: 'memory', text: 'Bravo, put right.', old: 'Bravo.' });
    expect(draft()).toBeNull();
    expect(lines()).toEqual(['Alpha.', 'Bravo, put right.', 'Charlie.']);
    expect(document.activeElement).toBe($('bot-memory-edit-memory-1'));
  });

  it('a refusal says why and keeps the words; typing on clears it', async () => {
    save.mockResolvedValueOnce({ ok: false, error: 'refused', why: 'key' });
    await click('bot-memory-add-memory');
    await type('token');
    $('bot-memory-save-memory')?.focus();
    await click('bot-memory-save-memory');
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('bots.memory.refused.key');
    expect(draft()?.value).toBe('token');
    expect(document.activeElement).toBe(draft());
    await type('token, in the key store');
    expect(host.querySelector('[role="alert"]')).toBeNull();
    save.mockRejectedValueOnce(new Error('gone'));
    await click('bot-memory-save-memory');
    expect(host.querySelector('[data-bot-memory-refused="failed"]')).not.toBeNull();
    expect(draft()?.value).toBe('token, in the key store');
  });

  it('says how much is too much while it is typed', async () => {
    await click('bot-memory-edit-people-0');
    await type('x'.repeat(memoryLimit('people')), 'people');
    expect(host.querySelector('[data-bot-memory-over]')).toBeNull();
    await type('x'.repeat(memoryLimit('people') + 7), 'people');
    expect(host.querySelector('[data-bot-memory-over]')?.textContent).toBe('bots.memory.refused.full:{"over":7}');
  });

  it('keeps the words when a bot changed the entry meanwhile, and adds them as a new one', async () => {
    await click('bot-memory-edit-memory-1');
    await type('My Bravo.');
    const field = draft();
    lists.memory = ['Alpha.', 'Bravo by the bot.', 'Charlie.'];
    await act(async () => reread());
    expect(host.querySelector('[data-bot-memory-gone]')).not.toBeNull();
    // The same box, where it was, still focused.
    expect(draft()).toBe(field);
    expect(document.activeElement).toBe(field);
    expect(lines()).toEqual(['Alpha.', 'My Bravo.', 'Bravo by the bot.', 'Charlie.']);
    expect($('bot-memory-save-memory')?.textContent).toBe('bots.memory.addAsNew');
    await click('bot-memory-save-memory');
    expect(save).toHaveBeenLastCalledWith({ botId: BOT, target: 'memory', text: 'My Bravo.' });
    expect(lines()).toEqual(['Alpha.', 'Bravo by the bot.', 'Charlie.', 'My Bravo.']);
  });

  it('the same when main says so first', async () => {
    save.mockResolvedValueOnce({ ok: false, error: 'changed', why: 'changed' });
    await click('bot-memory-edit-memory-0');
    await type('My Alpha.');
    await click('bot-memory-save-memory');
    expect(host.querySelector('[data-bot-memory-gone]')).not.toBeNull();
    expect(draft()?.value).toBe('My Alpha.');
  });

  it('a bot whose sessions load none of it says so, and offers no Add in its own notes', async () => {
    const hermes = { bot: { id: BOT, name: 'Dev', engine: { kind: 'acp' } } } as unknown as FactoryBotRow;
    await act(async () => root.render(<BotMemory row={hermes} t={t} port={port} historyPort={{ available: false } as BotMemoryHistoryPort} />));
    expect(host.textContent).toContain('bots.memory.hintNotLoaded');
    expect($('bot-memory-add-memory')).toBeNull();
    expect($('bot-memory-edit-memory-0')).not.toBeNull();
    expect($('bot-memory-add-people')).not.toBeNull();
  });

  it('tells the page while words wait unsaved; Escape only closes an editor with nothing typed', async () => {
    const escape = () => act(async () => { draft()?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
    await click('bot-memory-add-memory');
    await escape();
    expect(draft()).toBeNull();
    await click('bot-memory-edit-memory-0');
    expect(onDraftChange).toHaveBeenLastCalledWith(false);
    await type('Alpha, longer.');
    expect(onDraftChange).toHaveBeenLastCalledWith(true);
    await escape();
    expect(draft()?.value).toBe('Alpha, longer.');
    await click('bot-memory-cancel-memory');
    expect(onDraftChange).toHaveBeenLastCalledWith(false);
    expect(lines()).toEqual(['Alpha.', 'Bravo.', 'Charlie.']);
  });
});
