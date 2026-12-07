// @vitest-environment jsdom
// The Notes history dialog: rows newest first under their day, Undo only
// for a selected row that can be undone, the reason for one that cannot,
// the empty state, and the profile's History opening it.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setFactoryBotPort, type FactoryBotPort, type FactoryBotRow } from '../../Room/factoryPorts';
import type { MemoryHistoryRowView } from '../../../../shared/botMemory';
import { BotMemoryHistory, historySummary, type BotMemoryHistoryPort } from '../BotMemoryHistory';
import { BotMemory, type BotMemoryPort } from '../BotMemory';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const t = (key: string, vars?: Record<string, string | number>) => (vars ? `${key}:${JSON.stringify(vars)}` : key);
const BOT = 'bot-0000000a';

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  setFactoryBotPort({ subscribe: () => () => undefined } as unknown as FactoryBotPort);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  setFactoryBotPort(null);
});

const view = (id: string, over: Partial<MemoryHistoryRowView> = {}): MemoryHistoryRowView => ({ id, at: Date.now(), kind: 'bot', added: [], removed: [], unresolved: 0, undoable: true, ...over });

function fakePort(rows: MemoryHistoryRowView[]): BotMemoryHistoryPort & { historyUndo: ReturnType<typeof vi.fn> } {
  return {
    available: true,
    history: async () => ({ ok: true, rows }),
    historyUndo: vi.fn(async () => ({ ok: true as const })),
  };
}

const $ = (sel: string) => document.body.querySelector(sel) as HTMLElement | null;

describe('BotMemoryHistory', () => {
  it('words each kind of change', () => {
    expect(historySummary(t, view('a', { added: ['x'] }))).toBe('bots.memoryHistory.added');
    expect(historySummary(t, view('b', { added: ['x'], removed: ['y'] }))).toBe('bots.memoryHistory.replaced');
    expect(historySummary(t, view('c', { kind: 'owner', removedCount: 2 }))).toBe('bots.memoryHistory.removedMany:{"count":2}');
    expect(historySummary(t, view('d', { kind: 'tidy', added: ['m'], removed: ['a', 'b'] }))).toBe('bots.memoryHistory.tidied:{"count":3}');
  });

  it('shows the empty state', async () => {
    await act(async () => root.render(<BotMemoryHistory botId={BOT} t={t} port={fakePort([])} onClose={() => undefined} />));
    expect($('[data-testid="bot-memory-history-empty"]')).not.toBeNull();
    expect(($('[data-testid="bot-memory-history-undo"]') as HTMLButtonElement).disabled).toBe(true);
  });

  it('undoes only a selected row that can be undone, and says why for one that cannot', async () => {
    const port = fakePort([
      view('r1', { added: ['Deploys on Monday.'], removed: ['Deploys on Friday.'] }),
      view('r2', { added: ['v2'], undoable: false, why: 'changed' }),
    ]);
    await act(async () => root.render(<BotMemoryHistory botId={BOT} t={t} port={port} onClose={() => undefined} />));
    const undo = $('[data-testid="bot-memory-history-undo"]') as HTMLButtonElement;
    expect(undo.disabled).toBe(true);
    expect(document.activeElement).toBe($('[data-testid="bot-memory-history-done"]'));
    await act(async () => $('[data-testid="bot-memory-history-row-r2"]')!.click());
    expect($('[data-testid="bot-memory-history-why"]')!.textContent).toBe('bots.memoryHistory.why.changed');
    expect(undo.disabled).toBe(true);
    await act(async () => $('[data-testid="bot-memory-history-row-r1"]')!.click());
    expect($('[data-testid="bot-memory-history-row-r1"]')!.getAttribute('aria-pressed')).toBe('true');
    expect($('[data-testid="bot-memory-history-why"]')).toBeNull();
    expect(undo.disabled).toBe(false);
    await act(async () => undo.click());
    expect(port.historyUndo).toHaveBeenCalledWith({ botId: BOT, id: 'r1' });
    expect($('[data-testid="bot-memory-history-result"]')!.textContent).toBe('bots.memoryHistory.undone');
  });

  it("opens from the notes list's History", async () => {
    const memory: BotMemoryPort = {
      available: true,
      read: async () => ({ ok: true, memory: { target: 'memory', entries: [], used: 0, limit: 2200 }, user: { target: 'user', entries: [], used: 0, limit: 1400 } }),
      remove: async () => ({ ok: true }),
      clear: async () => ({ ok: true }),
    };
    const row = { bot: { id: BOT, name: 'Dev' } } as unknown as FactoryBotRow;
    await act(async () => root.render(<BotMemory row={row} t={t} port={memory} historyPort={fakePort([])} />));
    expect($('[data-testid="bot-memory-history-user"]')).toBeNull();
    await act(async () => $('[data-testid="bot-memory-history-memory"]')!.click());
    expect($('[data-testid="bot-memory-history"]')).not.toBeNull();
  });
});
