// @vitest-environment jsdom
//
// The owner's form for a routine that a changed web page starts, and what the
// routine's page says of the watch.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PAGE_STUCK, PAGE_TROUBLES, type BotRoutine, type RoutineOwnerSetParams } from '../../../../shared/botRoutine';
import { webAddress } from '../../../../main/factory/webPage';
import { loadLocale, setLocale } from '../../../i18n';
import { useStore } from '../../../stores';
import SchedulesView from '../SchedulesView';
import { typedAddress } from '../PageRoutine';

const LEAD = 'bot-0000000a';
const DEV = 'bot-0000000b';
const HOUR = 3_600_000;
const URL_ = 'https://example.com/notices';
const page = (over: Partial<BotRoutine> = {}, rule: object = {}): BotRoutine => ({
  id: 'r-page0001', botId: LEAD, workspaceId: 'ws-1', title: 'Notices', prompt: 'Tell me.', author: 'owner',
  schedule: { kind: 'page', url: URL_, everyMs: HOUR, ...rule }, state: 'active', createdAt: 1, updatedAt: 1, page: { next: 0 }, ...over,
});
const claude = { kind: 'claude-sdk' };
const ROWS = [{ id: LEAD, name: 'Lead', engine: claude, web: true }, { id: DEV, name: 'Dev', engine: claude }, { id: 'bot-0000000c', name: 'Other', engine: { kind: 'acp' }, web: true }];

let root: Root | null = null;
let box: HTMLElement;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  box?.remove();
  vi.unstubAllGlobals();
  setLocale('en');
});

async function mount(routines: BotRoutine[], bots: object[] = ROWS, set = vi.fn(async (_p: RoutineOwnerSetParams): Promise<unknown> => ({ ok: true, id: 'r-page0001' }))) {
  const routineOwner = vi.fn(async () => ({ ok: true }));
  vi.stubGlobal('electronAPI', { platform: 'darwin', factory: { listRoutines: async () => routines, listBots: async () => ({ bots: bots.map((bot) => ({ bot })) }), onBotEvent: () => () => undefined, routineSet: set, routineOwner } });
  useStore.setState({ automations: [], automationRuns: [], schedulesSelectedId: null, schedulesRoutineId: null, toasts: [] });
  box = document.createElement('div');
  document.body.appendChild(box);
  root = createRoot(box);
  await act(async () => root?.render(<SchedulesView />));
  return { set, routineOwner };
}
const $ = <T extends HTMLElement>(q: string): T => {
  const el = box.querySelector<T>(q);
  if (!el) throw new Error(`no ${q}`);
  return el;
};
const has = (q: string): boolean => box.querySelector(q) !== null;
const click = async (q: string) => { await act(async () => { $(q).click(); }); };
const fill = async (q: string, value: string) => {
  const el = $<HTMLInputElement>(q);
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el) as object, 'value')?.set?.call(el, value);
    el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
  });
};

describe('a routine that a changed web page starts', () => {
  it('is offered while a bot is on Claude, and not otherwise', async () => {
    await mount([], [ROWS[2]]);
    expect(has('[data-page-routine-new]')).toBe(false);
    act(() => root?.unmount());
    await mount([]);
    expect($('[data-page-routine-new]').textContent).toBe('When a web page changes');
    await click('[data-page-routine-new]');
    expect([...$('[data-page-routine-bot]').querySelectorAll('option')].map((o) => o.textContent)).toEqual(['Choose…', 'Lead', 'Dev']);
  });

  it('is made from a bot, an address and what counts; what is missing or wrong is said, and nothing is sent', async () => {
    const { set } = await mount([]);
    await click('[data-page-routine-new]');
    await click('[data-page-routine-save]');
    expect(has('[data-page-routine-missing]')).toBe(true);
    await fill('[data-page-routine-bot]', LEAD);
    await fill('[data-page-routine-address]', 'not an address');
    await fill('[data-page-routine-prompt]', 'Tell me of each.\nWith its date.');
    await click('[data-page-routine-save]');
    expect($('[data-page-routine-address-bad]').textContent).toContain('public page');
    await fill('[data-page-routine-address]', 'example.com/notices');
    // Words are asked for only where they count.
    expect(has('[data-page-routine-words]')).toBe(false);
    await fill('[data-page-routine-counts]', 'gone');
    await click('[data-page-routine-save]');
    expect(has('[data-page-routine-missing]')).toBe(true);
    expect(set).not.toHaveBeenCalled();
    await fill('[data-page-routine-words]', ' Sold out ');
    await fill('[data-page-routine-every]', String(6 * HOUR));
    await click('[data-page-routine-save]');
    expect(set).toHaveBeenCalledWith({ botId: LEAD, title: 'Tell me of each.', prompt: 'Tell me of each.\nWith its date.', schedule: { kind: 'page', url: URL_, everyMs: 6 * HOUR, word: 'Sold out', gone: true } });
    expect(useStore.getState().schedulesRoutineId).toBe('r-page0001');
  });

  it('each thing that may count is sent as what it is; words typed for another are not', async () => {
    for (const [counts, want] of [['new', {}], ['part', { part: 'w' }], ['comes', { word: 'w' }]] as const) {
      const { set } = await mount([], [ROWS[0]]);
      await click('[data-page-routine-new]');
      await fill('[data-page-routine-address]', URL_);
      await fill('[data-page-routine-prompt]', 'x');
      await fill('[data-page-routine-counts]', 'gone');
      await fill('[data-page-routine-words]', 'w');
      await fill('[data-page-routine-counts]', counts);
      await click('[data-page-routine-save]');
      expect(set.mock.calls[0]?.[0].schedule).toEqual({ kind: 'page', url: URL_, everyMs: HOUR, ...want });
      act(() => root?.unmount());
    }
  });

  it('a bot that may not search the web says so, with the way to its settings; main\'s reason stays too', async () => {
    const { set } = await mount([], ROWS, vi.fn(async () => ({ ok: false, message: 'too many routines' })));
    await click('[data-page-routine-new]');
    await fill('[data-page-routine-bot]', DEV);
    expect($('[data-page-routine-web-off]').textContent).toContain('Dev may not search the web yet');
    expect($<HTMLButtonElement>('[data-page-routine-save]').disabled).toBe(true);
    await fill('[data-page-routine-bot]', LEAD);
    expect(has('[data-page-routine-web-off]')).toBe(false);
    await fill('[data-page-routine-address]', URL_);
    await fill('[data-page-routine-prompt]', 'x');
    await click('[data-page-routine-save]');
    expect(set).toHaveBeenCalledTimes(1);
    expect($('[data-page-routine-error]').textContent).toContain('too many routines');
    await fill('[data-page-routine-bot]', DEV);
    await click('[data-page-routine-web-off] button');
    expect(useStore.getState().botsSettingsAsk?.botId).toBe(DEV);
  });

  it('changes one the owner made, with what the form does not show kept; one a bot made has no Edit', async () => {
    const quietHours = { start: '22:00', end: '07:00' };
    const { set, routineOwner } = await mount([page({ quietHours }, { everyMs: 2 * HOUR, part: 'Prices' }), page({ id: 'r-page0002', author: undefined })]);
    await click('[data-bot-routine="r-page0001"] button');
    expect($('[data-routine-run]').textContent).toBe('Look now');
    await click('[data-routine-run]');
    expect(routineOwner).toHaveBeenCalledWith('run', LEAD, 'r-page0001');
    await click('[data-routine-edit]');
    expect([$<HTMLInputElement>('[data-page-routine-address]').value, $<HTMLInputElement>('[data-page-routine-words]').value, $<HTMLSelectElement>('[data-page-routine-every]').value]).toEqual([URL_, 'Prices', String(2 * HOUR)]);
    await fill('[data-page-routine-prompt]', 'Only the cheap ones.');
    await click('[data-page-routine-save]');
    expect(set).toHaveBeenCalledWith({ botId: LEAD, routineId: 'r-page0001', title: 'Notices', prompt: 'Only the cheap ones.', quietHours, schedule: { kind: 'page', url: URL_, everyMs: 2 * HOUR, part: 'Prices' } });
    await click('[data-bot-routine="r-page0002"] button');
    expect(has('[data-routine-edit]')).toBe(false);
  });

  it('its page says what is remembered, the page\'s own words as text, and when it was read', async () => {
    const at = Date.now();
    await mount([
      page({ page: { lookedAt: at - 60_000, next: at + HOUR, lines: 42, cut: true } }),
      page({ id: 'r-page0002', page: { lookedAt: at, next: at + HOUR, part: ['<img src=x onerror=alert(1)>', '[a](https://evil.example)'] } }, { part: 'Prices' }),
      page({ id: 'r-page0003', page: { lookedAt: at, next: at - 1, word: false, waiting: true } }, { word: 'In stock' }),
      page({ id: 'r-page0004', page: undefined }),
    ]);
    const notes = async (id: string): Promise<string> => { await click(`[data-bot-routine="${id}"] button`); return $('[data-page-routine-notes]').textContent ?? ''; };
    expect(await notes('r-page0001')).toMatch(/example\.com\/notices.*knows the 42 lines.*only its first part is read.*Last read .* · next look /);
    await notes('r-page0002');
    expect($('[data-page-routine-part]').textContent).toBe('<img src=x onerror=alert(1)>\n[a](https://evil.example)');
    expect(box.querySelectorAll('[data-page-routine-notes] img, [data-page-routine-notes] a')).toHaveLength(0);
    const waits = await notes('r-page0003');
    expect(waits).toContain('The bot has yet to look at it.');
    expect(waits).toContain('“In stock” is not on the page now.');
    expect(waits).not.toContain('next look');
    expect(await notes('r-page0004')).toContain('wmux has not read the page yet.');
  });

  it('its page says why it cannot be read, is not watched, or holds a change back, in every language; a paused one says none', async () => {
    await Promise.all((['ko', 'pl', 'zh'] as const).map(loadLocale));
    const next = Date.now() + HOUR;
    const views = [...PAGE_TROUBLES.map((trouble) => ({ next, trouble })), ...PAGE_STUCK.map((stuck) => ({ next, stuck })), { next, waiting: true as const, held: 'page' as const }, { next, waiting: true as const, held: 'bot' as const }];
    await mount([...views.map((v, i) => page({ id: `r-page1${String(i).padStart(3, '0')}`, page: v })), page({ id: 'r-page0009', state: 'paused', paused: { reason: 'owner', at: 1 }, page: { next, trouble: 'missing', waiting: true } })]);
    for (const locale of ['en', 'ko', 'pl', 'zh'] as const) {
      await act(async () => setLocale(locale));
      for (const [i, v] of views.entries()) {
        await click(`[data-bot-routine="r-page1${String(i).padStart(3, '0')}"] button`);
        expect(has('trouble' in v ? `[data-page-routine-trouble="${v.trouble}"]` : 'stuck' in v ? `[data-page-routine-stuck="${v.stuck}"]` : `[data-page-routine-held="${v.held}"]`)).toBe(true);
        expect($('[data-page-routine-notes]').textContent).not.toMatch(/room\.|schedules\.|[{}]/);
      }
    }
    await click('[data-bot-routine="r-page0009"] button');
    expect(has('[data-page-routine-trouble], [data-page-routine-waiting]')).toBe(false);
    expect(has('[data-routine-run]')).toBe(false);
  });

  it('what was typed is still there after the way to the bot\'s settings, once', async () => {
    await mount([]);
    await click('[data-page-routine-new]');
    await fill('[data-page-routine-address]', URL_);
    await fill('[data-page-routine-counts]', 'comes');
    await fill('[data-page-routine-words]', 'In stock');
    await fill('[data-page-routine-every]', String(6 * HOUR));
    await fill('[data-page-routine-prompt]', 'Tell me at once.');
    await fill('[data-page-routine-bot]', DEV);
    await click('[data-page-routine-web-off] button');
    act(() => root?.unmount());
    const again = async () => { root = createRoot(box); await act(async () => root?.render(<SchedulesView />)); };
    await again();
    expect(['bot', 'address', 'counts', 'words', 'every', 'prompt', 'name'].map((f) => $<HTMLInputElement>(`[data-page-routine-${f}]`).value)).toEqual([DEV, URL_, 'comes', 'In stock', String(6 * HOUR), 'Tell me at once.', 'Tell me at once.']);
    act(() => root?.unmount());
    await again();
    expect(has('[data-page-routine-editor]')).toBe(false);
  });

  it('a form left half filled gives way to a routine that is asked for', async () => {
    await mount([page()]);
    await click('[data-page-routine-new]');
    await fill('[data-page-routine-bot]', DEV);
    await click('[data-page-routine-web-off] button');
    act(() => root?.unmount());
    act(() => useStore.getState().openRoutineInSchedules('r-page0001'));
    root = createRoot(box);
    await act(async () => root?.render(<SchedulesView />));
    expect([has('[data-page-routine-editor]'), has('[data-routine-detail]')]).toEqual([false, true]);
  });

  it('a chosen bot that is gone since is chosen anew, and no other one stands there instead', async () => {
    await mount([]);
    await click('[data-page-routine-new]');
    await fill('[data-page-routine-bot]', DEV);
    await click('[data-page-routine-web-off] button');
    act(() => root?.unmount());
    box.remove();
    await mount([], [ROWS[0]]);
    expect($<HTMLSelectElement>('[data-page-routine-bot]').selectedOptions[0]?.textContent).toBe('Choose…');
    await fill('[data-page-routine-bot]', LEAD);
    expect($<HTMLSelectElement>('[data-page-routine-bot]').value).toBe(LEAD);
  });

  it('says so too when no bot is on Claude any more', async () => {
    await mount([page({ botId: 'bot-0000000c' })], [ROWS[2]]);
    await click('[data-bot-routine="r-page0001"] button');
    await click('[data-routine-edit]');
    expect($('[data-page-routine-not-claude]').textContent).toContain('Other is not on Claude');
  });

  it('a routine whose bot left Claude is opened with its name, and says what it needs instead of asking for a bot', async () => {
    await mount([page({ botId: 'bot-0000000c' })]);
    await click('[data-bot-routine="r-page0001"] button');
    await click('[data-routine-edit]');
    expect($<HTMLSelectElement>('[data-page-routine-bot]').selectedOptions[0]?.textContent).toBe('Other');
    expect($('[data-page-routine-not-claude]').textContent).toContain('Other is not on Claude');
    expect($<HTMLButtonElement>('[data-page-routine-save]').disabled).toBe(true);
  });

  it('says what does not count as new, how much of a part is watched, and when it is not looked at', async () => {
    await mount([page({ quietHours: { start: '22:00', end: '07:00' } })]);
    await click('[data-bot-routine="r-page0001"] button');
    expect($('[data-page-routine-quiet]').textContent).toContain('22:00–07:00');
    expect($('[data-routine-detail]').textContent).toContain('tells you in your 1:1 chat with it');
    await click('[data-page-routine-new]');
    expect($('[data-page-routine-editor]').textContent).toContain('only a date or a plain number in a line changed, you do not');
    expect($('[data-page-routine-editor]').textContent).toContain('tells you in your 1:1 chat with it');
    await fill('[data-page-routine-counts]', 'part');
    expect($('[data-page-routine-editor]').textContent).toContain('30 lines');
    expect($('[data-page-routine-editor]').textContent).not.toContain('plain number changed');
  });

  it('lists what the bot found nothing in, as plain text', async () => {
    await mount([page({ page: { next: 0, nothing: [{ at: 2, line: '**Only** the date' }, { at: 1, line: 'A typo' }] } })]);
    await click('[data-bot-routine="r-page0001"] button');
    const rows = [...box.querySelectorAll('[data-page-routine-nothing] li')].map((l) => l.textContent);
    expect(rows).toEqual([expect.stringContaining('**Only** the date'), expect.stringContaining('A typo')]);
  });

  it('takes no address that main does not', () => {
    for (const a of ['example.com', ' https://example.com/a?b=1 ', 'http://example.com', 'https://sub.example.co.kr/x']) expect(webAddress(typedAddress(a)), a).not.toBeNull();
    for (const a of ['', 'notices', 'ftp://example.com', 'https://example.com:8080/', 'https://me@example.com/', 'localhost', 'https://192.168.0.1/', 'https://a b.com']) expect(typedAddress(a), a).toBeNull();
  });
});
