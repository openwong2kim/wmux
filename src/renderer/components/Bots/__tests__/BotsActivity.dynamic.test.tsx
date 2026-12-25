// @vitest-environment jsdom
// The Activity list beside a bot's chat: its words, where a row leads, what
// folds, and that "Nothing went out" is said only when main knows it.
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BotActivityList, BotActivityNotes, BotActivityRow } from '../../../../shared/botActivity';
import { en } from '../../../i18n/locales/en';
import { ko } from '../../../i18n/locales/ko';
import { pl } from '../../../i18n/locales/pl';
import { zh } from '../../../i18n/locales/zh';
import BotsActivityPanel, { foldRows } from '../BotsActivity';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const t = (key: string, vars?: Record<string, string | number>) => key.replace('botsPage.activity.', '') + (vars ? `(${Object.values(vars).join(',')})` : '');
const NOW = new Date(2026, 11, 25, 12).getTime();
const at = (n: number) => NOW - n * 60_000;
const file = (n: number, gone = false): BotActivityRow => ({ id: `file:${n}`, at: at(n), kind: 'file', path: `d/${n}.md`, name: `${n}.md`, ...(gone ? {} : { file: { mediaType: 'text/markdown', bytes: 3 } }) });

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

async function mount(list: BotActivityList | undefined, over: Partial<React.ComponentProps<typeof BotsActivityPanel>> = {}) {
  const w = window as unknown as { electronAPI: unknown };
  const before = w.electronAPI;
  const openExternal = vi.fn(async () => undefined);
  const activity = vi.fn(async () => list);
  w.electronAPI = { factory: list ? { activity, onBotEvent: () => () => undefined } : {}, shell: { openExternal } };
  const el = document.body.appendChild(document.createElement('div'));
  const root = createRoot(el);
  const does = { onOut: vi.fn(), onOpenFile: vi.fn(), onOpenThread: vi.fn(), onOpenSettings: vi.fn(), onClose: vi.fn() };
  await act(async () => root.render(<BotsActivityPanel botId="b" workspaceId="w1" name="Webby" t={t} tabs={null} out={false} now={NOW} {...does} {...over} />));
  cleanups.push(() => { act(() => root.unmount()); el.remove(); w.electronAPI = before; });
  return { el, openExternal, activity, ...does };
}
const ok = (rows: BotActivityRow[], notes: BotActivityNotes = {}): BotActivityList => ({ ok: true, rows, notes });
const rowsOf = (el: HTMLElement) => [...el.querySelectorAll<HTMLElement>('[data-bots-activity-row]')];
const note = (el: HTMLElement, id: string) => el.querySelector(`[data-bots-activity-note="${id}"]`)?.textContent ?? null;

const ROWS: BotActivityRow[] = [
  { id: '1', at: at(1), kind: 'task', taskId: 'x', title: 'Fix it', ended: 'done', out: true, pr: 7, url: 'https://github.com/o/r/pull/7' },
  { id: '2', at: at(2), kind: 'task', taskId: 'y', title: 'Look', ended: 'failed' },
  { id: '3', at: at(3), kind: 'task', taskId: 'z', title: 'Here', ended: 'stopped', threadId: 'dm:bot-0000000a' },
  { id: '4', at: at(4), kind: 'act', act: 'comment', number: 12, repo: 'github.com/o/r', url: 'https://github.com/o/r/pull/12', out: true },
  { id: '5', at: at(5), kind: 'act', act: 'merge', number: 13, repo: 'github.com/o/r', out: true, unconfirmed: true },
  file(6),
  file(7, true),
  { id: '8', at: at(8), kind: 'routine', routineId: 'r', title: 'Morning' },
  { id: '9', at: at(9), kind: 'commands' },
];

describe('the rows', () => {
  it('say what was done, and lead to GitHub, the thread, the file or the settings; the others are plain', async () => {
    const m = await mount(ok(ROWS));
    expect(rowsOf(m.el).map((r) => r.firstElementChild?.textContent)).toEqual([
      'task.done(Fix it)', 'task.failed(Look)', 'task.stopped(Here)', 'act.comment(#12)', 'unconfirmed(act.merge(#13))', 'file(6.md)', 'file(7.md)', 'routine(Morning)', 'commands',
    ]);
    expect(rowsOf(m.el).map((r) => r.tagName === 'BUTTON')).toEqual([true, true, false, true, false, true, false, true, false]);
    for (const r of rowsOf(m.el)) act(() => r.click());
    expect(m.openExternal.mock.calls).toEqual([['https://github.com/o/r/pull/7'], ['https://github.com/o/r/pull/12']]);
    expect(m.onOpenThread).toHaveBeenCalledExactlyOnceWith('w1', 'task:y');
    expect(m.onOpenSettings).toHaveBeenCalledTimes(1);
    expect(m.onOpenFile).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ workspaceId: 'w1', listed: true, file: { id: 'f:d/6.md', name: '6.md', mediaType: 'text/markdown', bytes: 3 }, made: { botId: 'b', ref: { kind: 'folder', path: 'd/6.md' } } }));
    expect(rowsOf(m.el)[0].lastElementChild?.textContent).toMatch(/^opened\(#7\) · /);
    expect(rowsOf(m.el)[6].lastElementChild?.textContent).toMatch(/^gone · /);
  });

  it('three or more of a kind in a row fold into one, which opens', async () => {
    expect(foldRows([file(1), file(2)]).map((r) => r.length)).toEqual([1, 1]);
    const m = await mount(ok([file(1), file(2), file(3), ROWS[8], file(4)]));
    expect(rowsOf(m.el)).toHaveLength(2);
    const fold = m.el.querySelector<HTMLButtonElement>('[data-bots-activity-fold="file"]')!;
    expect(fold.textContent).toContain('many.file(3,)');
    act(() => fold.click());
    expect(fold.getAttribute('aria-expanded')).toBe('true');
    expect(rowsOf(m.el)).toHaveLength(5);
  });

  it('a file\'s Back opens its fold and puts the focus on it', async () => {
    const m = await mount(ok([file(1), file(2), file(3)]), { returnTo: 'f:d/2.md' });
    expect(document.activeElement).toBe(rowsOf(m.el)[1]);
    act(() => m.el.querySelector<HTMLButtonElement>('[data-bots-activity-fold]')!.click());
    expect(rowsOf(m.el)).toHaveLength(0);
  });
});

describe('Went out', () => {
  it('keeps what left this computer; the switch is the owner\'s', async () => {
    const m = await mount(ok(ROWS), { out: true });
    expect(rowsOf(m.el)).toHaveLength(3);
    expect(note(m.el, 'out')).toBeNull();
    act(() => m.el.querySelector<HTMLButtonElement>('[data-testid="bots-activity-out"]')!.click());
    expect(m.onOut).toHaveBeenCalledExactlyOnceWith(false);
  });

  it('says nothing went out only when main knows it, else one sentence and the strongest reason', async () => {
    expect(note((await mount(ok([ROWS[8]]), { out: true })).el, 'out')).toBe('nothing');
    const m = await mount(ok([], { tasks: ['web', 'code'], searchBefore: NOW, unknownBefore: NOW }), { out: true });
    expect(m.el.querySelectorAll('[data-bots-activity-note]')).toHaveLength(1);
    expect(note(m.el, 'out')).toBe('nothing mayTasks.web_code');
    const line = async (notes: BotActivityNotes) => note((await mount(ok([], notes), { out: true })).el, 'out');
    expect(await line({ searchBefore: NOW })).toMatch(/^nothing search\(/);
    expect(await line({ searchBefore: NOW, panes: true, cut: [{ what: 'acts' }, { what: 'keys' }] })).toBe('unread(record.acts)');
    expect(await line({ tasks: [] })).toBe('nothing mayTasks.any');
    expect(await line({ cut: [{ what: 'keys' }] })).toBe('nothing');
    // With a row of it, only what stays unknown.
    expect(note((await mount(ok(ROWS, { ownTools: true }), { out: true })).el, 'out')).toBe('ownTools');
  });
});

it('has a sentence for every combination of what a task worked with, in every language', () => {
  const reach = ['web', 'connections', 'code'];
  const all = Array.from({ length: 8 }, (_, bits) => reach.filter((_r, i) => bits & (1 << i)).join('_') || 'any');
  for (const words of [en, ko, pl, zh]) for (const c of all) expect((words as Record<string, string>)[`botsPage.activity.mayTasks.${c}`], c).toBeTruthy();
});

it('its searches and opened pages of a day are one row, one of them in the singular', async () => {
  const web = (id: string, searches: number, pages: number): BotActivityRow => ({ id, at: at(1), kind: 'web', searches, pages, out: true });
  const m = await mount(ok([web('a', 6, 3), web('b', 1, 0), web('c', 0, 1)]), { out: true });
  expect(rowsOf(m.el).map((r) => [r.tagName, r.firstElementChild?.textContent, r.lastElementChild?.textContent?.split(' · ')[0]])).toEqual([
    ['DIV', 'searched(6)', 'pages(3)'], ['DIV', 'searchedOne(1)', expect.not.stringContaining('pages')], ['DIV', 'pagesOne(1)', expect.not.stringContaining('pages')]]);
});

it('a branch that was pushed says so under its task, or alone', async () => {
  const m = await mount(ok([{ id: 'a', at: at(1), kind: 'task', taskId: 'x', title: 'Fix', ended: 'done', out: true, pushed: true }, { id: 'b', at: at(2), kind: 'act', act: 'push', out: true }]), { out: true });
  expect(rowsOf(m.el).map((r) => r.textContent)).toEqual([expect.stringMatching(/^task\.done\(Fix\)pushed · /), expect.stringMatching(/^act\.push\(\)/)]);
});

it('an empty list, a record cut short, and one that could not be read', async () => {
  expect(note((await mount(ok([]))).el, 'empty')).toBe('empty(Webby)');
  const cut = (await mount(ok([], { cut: [{ what: 'tasks' }] }))).el;
  expect([note(cut, 'empty'), note(cut, 'limits')]).toEqual([null, 'unread(record.tasks)']);
  expect(note((await mount(ok([ROWS[8]], { searchBefore: NOW, cut: [{ what: 'commands', since: NOW }] }))).el, 'limits')).toMatch(/^since\(record\.commands,/);
  expect(note((await mount({ ok: false, error: 'x' })).el, 'failed')).toBe('failed(x)');
  expect(note((await mount(undefined)).el, 'failed')).toBe('failed()');
});
