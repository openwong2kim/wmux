// @vitest-environment jsdom
// The Files list beside a bot's chat, and what a row of it opens.
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BotFileRow, BotFilesList } from '../../../../shared/botFilesList';
import BotsFilePanel, { type OpenRoomFile } from '../BotsFiles';
import BotsFilesPanel, { fileGroup, ofThisBot, READ_AGAIN_MS } from '../BotsFilesList';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const t = (key: string, vars?: Record<string, string | number>) => (vars ? `${key}(${Object.values(vars).join(',')})` : key);
const NOW = new Date(2026, 11, 25, 12).getTime();
const day = (back: number) => new Date(2026, 11, 25 - back, 9).getTime();
const row = (name: string, at: number, ref: BotFileRow['ref'], threadId?: string): BotFileRow => ({ ref, file: { name, mediaType: 'text/markdown', bytes: 2048 }, at, ...(threadId && { threadId }) });
const ROWS = [
  row('notes.md', day(0), { kind: 'folder', path: 'notes.md' }),
  row('report.md', day(3), { kind: 'card', workspaceId: 'w1', fileId: 'a'.repeat(32) }, 'dm:bot-0000000a'),
  row('Morning report', day(3), { kind: 'report', workspaceId: 'w1', cardId: 'c9' }),
  row('printers.md', day(40), { kind: 'folder', path: '2026-11-15 Printers/printers.md' }),
];

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

async function mount(node: React.ReactNode, workFolder: Record<string, unknown>) {
  const w = window as unknown as { electronAPI: unknown };
  const before = w.electronAPI;
  let tell: () => void = () => undefined;
  w.electronAPI = { factory: { workFolder, onBotEvent: (f: () => void) => { tell = f; return () => undefined; } } };
  const el = document.body.appendChild(document.createElement('div'));
  const root = createRoot(el);
  await act(async () => root.render(node));
  cleanups.push(() => { act(() => root.unmount()); el.remove(); w.electronAPI = before; });
  return { el, show: (n: React.ReactNode) => act(async () => root.render(n)), tell: () => act(async () => tell()) };
}
const panel = (over: Partial<React.ComponentProps<typeof BotsFilesPanel>> = {}) => <BotsFilesPanel botId="b" workspaceId="w1" name="Webby" t={t} filter="" onFilter={() => undefined} onOpen={() => undefined} onClose={() => undefined} now={NOW} {...over} />;
const answers = (list: BotFilesList) => ({ files: vi.fn(async () => list) });
const rowsOf = (el: HTMLElement) => [...el.querySelectorAll<HTMLButtonElement>('[data-bots-files-row]')];
const notes = (el: HTMLElement) => [...el.querySelectorAll('[data-bots-files-note]')].map((n) => n.getAttribute('data-bots-files-note'));

it('groups by day: today, yesterday, the last seven days, then months, over a change of the clocks too', () => {
  expect([0, 1, 2, 6, 7, 40].map((b) => fileGroup(day(b), NOW))).toEqual(['today', 'yesterday', 'week', 'week', '2026-12', '2026-11']);
  expect(fileGroup(new Date(2026, 9, 24, 23, 59).getTime(), new Date(2026, 9, 25, 12).getTime())).toBe('yesterday');
});

it('reads only for events that may be of this bot', () => {
  const of = (e: Parameters<typeof ofThisBot>[0]) => ofThisBot(e, 'b', 'w1');
  const status = (botId: string) => ({ type: 'bot.status' as const, status: { botId } as never });
  expect([undefined, status('b'), { type: 'bots-changed' as const }, { type: 'bots-changed' as const, botId: 'b' }, { type: 'commands-changed' as const, botId: 'b' }, { type: 'approvals-changed' as const, workspaceId: 'w1' }].map(of)).toEqual(Array(6).fill(true));
  expect([status('c'), { type: 'bots-changed' as const, botId: 'c' }, { type: 'commands-changed' as const, botId: 'c' }, { type: 'approvals-changed' as const, workspaceId: 'w2' }, { type: 'secrets-changed' as const }].map(of)).toEqual(Array(5).fill(false));
});

describe('the list', () => {
  it('shows each file with where it is, filters by name or folder, and opens a row', async () => {
    const onOpen = vi.fn();
    const { el, show } = await mount(panel({ onOpen }), answers({ ok: true, rows: ROWS }));
    expect([...el.querySelectorAll('[data-bots-files-group]')].map((g) => g.getAttribute('data-bots-files-group'))).toEqual(['today', 'week', '2026-11']);
    expect(rowsOf(el).map((r) => r.lastElementChild!.textContent!.split(' · ')[0])).toEqual(['botsPage.files.inFolder', 'botsPage.files.inChat', 'botsPage.files.report', 'botsPage.files.inNamed(2026-11-15 Printers)']);
    // As the chat's own dates write it: no leading zero.
    expect(rowsOf(el)[0].lastElementChild!.textContent).toMatch(/\D9:00/);
    act(() => rowsOf(el)[1].click());
    act(() => rowsOf(el)[3].click());
    expect(onOpen.mock.calls.map(([o]) => [o.listed, o.file.id, o.made])).toEqual([
      [true, 'a'.repeat(32), undefined], [true, 'f:2026-11-15 Printers/printers.md', { botId: 'b', ref: ROWS[3].ref }]]);
    await show(panel({ filter: ' PRINT ' }));
    expect(rowsOf(el)).toHaveLength(1);
    await show(panel({ filter: 'zzz' }));
    expect(notes(el)).toEqual(['none']);
  });

  it('says when there is none, when it could not be read, and never "none" when something could not', async () => {
    expect(notes((await mount(panel(), answers({ ok: true, rows: [] }))).el)).toEqual(['empty']);
    expect(notes((await mount(panel(), answers({ ok: true, rows: [], partial: true }))).el)).toEqual(['partial']);
    expect(notes((await mount(panel(), answers({ ok: false, error: 'x' }))).el)).toEqual(['failed']);
    expect(notes((await mount(panel(), {})).el)).toEqual(['failed']);
  });

  it('reads again on a bot event and keeps the list when that fails; Back puts the focus on the row it came from', async () => {
    vi.useFakeTimers();
    cleanups.unshift(() => vi.useRealTimers());
    const w = { files: vi.fn(async (): Promise<BotFilesList> => ({ ok: true, rows: ROWS })) };
    const { el, tell } = await mount(panel({ returnTo: 'r:c9' }), w);
    expect(document.activeElement).toBe(rowsOf(el)[2]);
    w.files.mockResolvedValueOnce({ ok: false, error: 'gone' });
    await tell();
    // Not before the pause is over, and once for all that came meanwhile.
    await tell();
    expect(w.files).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(READ_AGAIN_MS); });
    expect(w.files).toHaveBeenCalledTimes(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(3 * READ_AGAIN_MS); });
    expect(w.files).toHaveBeenCalledTimes(2);
    expect(rowsOf(el)).toHaveLength(4);
  });
});

describe('a row, open', () => {
  const show = async (made: OpenRoomFile['made'], read: unknown, fileReveal = vi.fn(async () => ({ ok: true }))) => {
    const fileRead = vi.fn(async () => read);
    const onBack = vi.fn();
    const m = await mount(<BotsFilePanel open={{ workspaceId: 'w1', file: { id: 'x', name: 'a.md', mediaType: 'text/markdown', bytes: 3 }, listed: true, made }} api={{ fileRead: vi.fn(), fileSave: vi.fn() } as never} t={t} onClose={() => undefined} onBack={onBack} />, { fileRead, fileReveal });
    return { ...m, fileRead, fileReveal, onBack };
  };
  const inFolder = { botId: 'b', ref: { kind: 'folder' as const, path: 'a.md' } };
  it('of the folder is read by main\'s record, shown in its folder instead of saved, and goes back', async () => {
    const m = await show(inFolder, { ok: true, file: { id: 'a.md', name: 'a.md', mediaType: 'text/markdown', bytes: 3 }, text: '# Hi' });
    expect(m.fileRead).toHaveBeenCalledExactlyOnceWith(inFolder);
    expect(m.el.querySelector('[data-bots-file-view="markdown"]')?.textContent).toBe('Hi');
    expect(m.el.querySelector('[data-bots-file-save]')).toBeNull();
    act(() => m.el.querySelector<HTMLButtonElement>('[data-bots-file-reveal]')!.click());
    expect(m.fileReveal).toHaveBeenCalledExactlyOnceWith(inFolder);
    act(() => m.el.querySelector<HTMLButtonElement>('[data-bots-file-back]')!.click());
    expect(m.onBack).toHaveBeenCalledTimes(1);
  });
  it('too big, or a report: says so, or shows its text with neither button', async () => {
    const big = await show(inFolder, { ok: true, file: { id: 'a.md', name: 'a.png', mediaType: 'image/png', bytes: 3e7 }, tooBig: true });
    expect(big.el.textContent).toContain('botsPage.file.tooBig');
    const report = await show({ botId: 'b', ref: { kind: 'report', workspaceId: 'w1', cardId: 'c' } }, { ok: true, file: { id: 'c', name: 'Morning report', mediaType: 'text/markdown', bytes: 3 }, text: 'all quiet' });
    expect(report.el.textContent).toContain('all quiet');
    expect(report.el.querySelector('[data-bots-file-save], [data-bots-file-reveal]')).toBeNull();
  });
});
