// @vitest-environment jsdom
// The digest's dialog: every line ticked at first, its source named; Apply
// sends the ticked ones with the edited words, Skip none; a refused line stays
// with its reason and words; the switch.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DigestAnswerRequest, DigestAnswerResult, DigestLineView } from '../../../../shared/botMemoryDigest';
import { useStore } from '../../../stores';
import { setFactoryBotPort, type FactoryBotPort, type FactorySettingsPort, type FactorySettingsView } from '../../Room/factoryPorts';
import { BotMemoryDigest, type BotMemoryDigestPort } from '../BotMemoryDigest';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const t = (key: string, vars?: Record<string, string | number>) => (vars ? `${key}:${JSON.stringify(vars)}` : key);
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

const at = new Date(2027, 0, 5, 14, 20).getTime();
const view = (id: string, over: Partial<DigestLineView> = {}): DigestLineView => ({ id, op: 'add', target: 'memory', botId: 'bot-0000000a', botName: 'Dev', text: `Line ${id}.`, from: { kind: 'message', at, words: 'What I wrote' }, ...over });
const LINES = [view('1'), view('2', { op: 'replace', target: 'user', text: 'Short.', entry: 'Long.' }), view('3', { op: 'drop', target: 'people', text: undefined, entry: 'Kim: a client.' }), view('4', { op: 'replace', text: 'X', gone: true })];
const $ = (sel: string) => document.body.querySelector(sel) as HTMLElement | null;
const box = (id: string) => $(`[data-digest-line="${id}"] [role="checkbox"]`) as HTMLButtonElement;
const press = (sel: string) => act(async () => { $(sel)!.click(); });

async function open(result: DigestAnswerResult = { ok: true, saved: 1, left: [] }, lines = LINES) {
  const answer = vi.fn(async (_req: DigestAnswerRequest) => result);
  const port: BotMemoryDigestPort = { available: true, read: async () => ({ ok: true, at: 7, lines }), answer };
  const set = vi.fn(async (p: Partial<FactorySettingsView>) => p as FactorySettingsView);
  const sp = { available: true, get: async () => ({ claudeAuth: 'apiKey' } as FactorySettingsView), set } as unknown as FactorySettingsPort;
  const onClose = vi.fn();
  await act(async () => root.render(<BotMemoryDigest t={t} onClose={onClose} port={port} settingsPort={sp} />));
  return { answer, set, onClose };
}

describe('BotMemoryDigest', () => {
  it('groups the lines by list, each with what it does, what it replaces and the message it comes from', async () => {
    await open();
    expect([...document.body.querySelectorAll('[data-testid="bot-memory-digest"] [role="group"]')].map((g) => g.getAttribute('aria-label'))).toEqual(['bots.memory.user', 'bots.memory.people', 'bots.memoryDigest.notesOf:{"bot":"Dev"}']);
    const two = $('[data-digest-line="2"]')!.textContent!;
    for (const s of ['bots.memoryDigest.replace', 'Short.', 'Long.', 'bots.memoryDigest.fromMessage', '“What I wrote”']) expect(two).toContain(s);
    expect($('[data-digest-line="3"]')!.textContent).toContain('Kim: a client.');
    expect($('[data-digest-edit="3"]')).toBeNull();
    expect(['1', '2', '3', '4'].map((id) => box(id).getAttribute('aria-checked'))).toEqual(['true', 'true', 'true', 'false']);
    expect(box('4').disabled).toBe(true);
  });

  it('Apply sends the ticked lines, an edited one in its new words, then closes and says what was saved', async () => {
    const toast = vi.spyOn(useStore.getState(), 'pushToast');
    const { answer, onClose } = await open({ ok: true, saved: 2, left: [{ id: '2', why: 'changed' }] });
    await act(async () => box('1').click());
    await press('[data-digest-edit="2"]');
    const field = $('[data-digest-draft="2"]') as HTMLTextAreaElement;
    const type = (v: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, v);
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await type(' ');
    expect(($('[data-testid="bot-memory-digest-apply"]') as HTMLButtonElement).disabled).toBe(true);
    await type('Very short.');
    await press('[data-testid="bot-memory-digest-apply"]');
    expect(answer).toHaveBeenCalledWith({ at: 7, lines: [{ id: '2', text: 'Very short.' }, { id: '3' }] });
    expect(onClose).toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith({ message: 'bots.memoryDigest.saved:{"count":2} bots.memoryDigest.leftOut:{"count":1}', level: 'info' });
  });

  it('can be closed without an answer', async () => {
    const { answer, onClose } = await open();
    await press('[aria-label="settings.close"]');
    expect(onClose).toHaveBeenCalled();
    expect(answer).not.toHaveBeenCalled();
  });

  it('Skip sends none', async () => {
    const { answer, onClose } = await open({ ok: true, saved: 0, left: [] });
    await press('[data-testid="bot-memory-digest-skip"]');
    expect(answer).toHaveBeenCalledWith({ at: 7, lines: [] });
    expect(onClose).toHaveBeenCalled();
  });

  it('a refused line stays open with its reason', async () => {
    const { onClose } = await open({ ok: true, saved: 0, left: [{ id: '1', why: 'full', over: 12 }] }, [view('1')]);
    await press('[data-testid="bot-memory-digest-apply"]');
    expect(onClose).not.toHaveBeenCalled();
    expect($('[data-digest-left="full"]')!.textContent).toBe('bots.memory.refused.full:{"over":12}');
  });

  it('nothing waiting says so; the switch shows the setting and changes it', async () => {
    const { set } = await open(undefined, []);
    expect($('[data-testid="bot-memory-digest-empty"]')).not.toBeNull();
    expect($('[data-testid="bot-memory-digest-skip"]')).toBeNull();
    const sw = '[data-testid="bot-memory-digest-switch"]';
    expect($(sw)!.getAttribute('aria-checked')).toBe('false');
    await press(sw);
    expect(set).toHaveBeenCalledWith({ memoryDigest: true });
    expect($(sw)!.getAttribute('aria-checked')).toBe('true');
    // Not written, but in force: the switch says so.
    set.mockRejectedValueOnce(new Error('disk'));
    await press(sw);
    expect($(sw)!.getAttribute('aria-checked')).toBe('false');
    expect($('[role="alert"]')!.textContent).toBe('bots.memoryDigest.switchFailed');
  });

  it('reads on while it is open, so that main keeps the card', async () => {
    vi.useFakeTimers();
    try {
      const read = vi.fn(async () => ({ ok: true as const, at: 7, lines: LINES }));
      const sp = { available: false } as unknown as FactorySettingsPort;
      await act(async () => root.render(<BotMemoryDigest t={t} onClose={() => undefined} port={{ available: true, read, answer: vi.fn() }} settingsPort={sp} />));
      await act(async () => { await vi.advanceTimersByTimeAsync(30 * 60_000); });
      expect(read.mock.calls.length).toBeGreaterThanOrEqual(4);
    } finally {
      vi.useRealTimers();
    }
  });
});
