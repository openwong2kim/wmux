// @vitest-environment jsdom
//
// The owner's form for a routine that new files start, and what the routine's
// page says of its files.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BotRoutine, RoutineOwnerSetParams } from '../../../../shared/botRoutine';
import { useStore } from '../../../stores';
import SchedulesView from '../SchedulesView';
import { routineScheduleText, routineStateText } from '../BotRoutines';
import { parseEndings } from '../FilesRoutine';

const LEAD = 'bot-0000000a';
const files = (over: Partial<BotRoutine> = {}): BotRoutine => ({
  id: 'r-files0001', botId: LEAD, workspaceId: 'ws-1', title: 'Sort bills', prompt: 'Sort them.', author: 'owner',
  schedule: { kind: 'files', folder: '/Users/me/Downloads', endings: ['pdf'] }, state: 'active', createdAt: 1, updatedAt: 1, files: { waiting: 0, missed: 0 }, ...over,
});
const view = (p: string) => ({ path: p, shown: p.replace('/Users/me', '~'), outside: false, noSearch: false, access: 'ask' });

let root: Root | null = null;
let box: HTMLElement;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  box?.remove();
  vi.unstubAllGlobals();
});

async function mount(routines: BotRoutine[], folders: Record<string, string[]>, set = vi.fn(async (_p: RoutineOwnerSetParams): Promise<unknown> => ({ ok: true, id: 'r-files0001' }))) {
  const routineOwner = vi.fn(async () => ({ ok: true }));
  vi.stubGlobal('electronAPI', {
    platform: 'darwin',
    factory: {
      listRoutines: async () => routines,
      listBots: async () => ({ bots: [{ bot: { id: LEAD, name: 'Lead' } }, { bot: { id: 'bot-0000000b', name: 'Dev' } }] }),
      onBotEvent: () => () => undefined,
      connected: { list: async (id: string) => ({ ok: true, available: true, folders: (folders[id] ?? []).map(view) }) },
      routineSet: set,
      routineOwner,
    },
  });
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
const click = async (q: string) => { await act(async () => { $(q).click(); }); };
const fill = async (q: string, value: string) => {
  const el = $<HTMLInputElement>(q);
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el) as object, 'value')?.set?.call(el, value);
    el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
  });
};

describe('a routine that new files start', () => {
  it('is offered only while a bot has a connected folder, also with no routine yet', async () => {
    await mount([], {});
    expect(box.querySelector('[data-bot-routines]')).toBeNull();
    act(() => root?.unmount());
    await mount([], { [LEAD]: ['/Users/me/Downloads'] });
    expect($('[data-files-routine-new]').textContent).toBe('When new files come');
  });

  it('is made from a bot, one of its folders and what to do; what is missing is said, and nothing is sent', async () => {
    const { set } = await mount([], { [LEAD]: ['/Users/me/Downloads', '/Users/me/Bills'], 'bot-0000000b': ['/Users/me/Scans'] });
    await click('[data-files-routine-new]');
    expect($('[data-files-routine-may]').textContent).toContain('without your approval');
    await click('[data-files-routine-save]');
    expect(set).not.toHaveBeenCalled();
    expect($('[data-files-routine-missing]')).toBeTruthy();
    await fill('[data-files-routine-bot]', LEAD);
    expect([...$('[data-files-routine-folder]').querySelectorAll('option')].map((o) => o.textContent)).toEqual(['Choose…', '~/Downloads', '~/Bills']);
    await fill('[data-files-routine-folder]', '/Users/me/Downloads');
    // Another bot's folder is not kept.
    await fill('[data-files-routine-bot]', 'bot-0000000b');
    expect($<HTMLSelectElement>('[data-files-routine-folder]').value).toBe('/Users/me/Scans');
    await fill('[data-files-routine-endings]', '.PDF, *.jpg');
    await fill('[data-files-routine-prompt]', 'Sort the scans.\nBy month.');
    await click('[data-files-routine-save]');
    expect(set).toHaveBeenCalledWith({ botId: 'bot-0000000b', title: 'Sort the scans.', prompt: 'Sort the scans.\nBy month.', schedule: { kind: 'files', folder: '/Users/me/Scans', endings: ['pdf', 'jpg'] } });
    expect(useStore.getState().schedulesRoutineId).toBe('r-files0001');
    expect(box.querySelector('[data-files-routine-editor]')).toBeNull();
  });

  it('opens with the bot and the folder filled in from a folder\'s line in the bot\'s settings', async () => {
    const { set } = await mount([], { [LEAD]: ['/Users/me/Downloads', '/Users/me/Bills'], 'bot-0000000b': ['/Users/me/Scans'] });
    await act(async () => useStore.getState().openNewFilesRoutine({ botId: LEAD, folder: '/Users/me/Bills' }));
    expect(useStore.getState().schedulesNewFiles).toBeNull();
    expect([$<HTMLSelectElement>('[data-files-routine-bot]').value, $<HTMLSelectElement>('[data-files-routine-folder]').value]).toEqual([LEAD, '/Users/me/Bills']);
    await fill('[data-files-routine-prompt]', 'Sort them.');
    await click('[data-files-routine-save]');
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ botId: LEAD, schedule: { kind: 'files', folder: '/Users/me/Bills' } }));
  });

  it('stays open with main\'s reason when it was not saved, and with what is no file ending', async () => {
    const { set } = await mount([], { [LEAD]: ['/Users/me/Downloads'] }, vi.fn(async () => ({ ok: false, message: 'too many routines' })));
    await click('[data-files-routine-new]');
    // The only bot and its only folder are chosen already.
    await fill('[data-files-routine-prompt]', 'Sort them.');
    await fill('[data-files-routine-endings]', 'a/b');
    await click('[data-files-routine-save]');
    expect(set).not.toHaveBeenCalled();
    await fill('[data-files-routine-endings]', '');
    await click('[data-files-routine-save]');
    expect(set.mock.calls[0]?.[0]).toMatchObject({ schedule: { kind: 'files', folder: '/Users/me/Downloads' } });
    expect($('[data-files-routine-error]').textContent).toContain('too many routines');
  });

  it('a save that ends after another form was opened leaves that form, with what is in it', async () => {
    let end = (_r: unknown): void => undefined;
    await mount([], { [LEAD]: ['/Users/me/Downloads'] }, vi.fn(() => new Promise((r) => { end = r; })));
    await click('[data-files-routine-new]');
    await fill('[data-files-routine-prompt]', 'Sort them.');
    await click('[data-files-routine-save]');
    await click('[data-files-routine-new]');
    await fill('[data-files-routine-prompt]', 'Another one.');
    await act(async () => { end({ ok: true, id: 'r-files0001' }); });
    expect($<HTMLTextAreaElement>('[data-files-routine-prompt]').value).toBe('Another one.');
    expect(useStore.getState().schedulesRoutineId).toBeNull();
  });

  it('says what came while nobody looked and starts it, and changes one the owner made', async () => {
    const { set, routineOwner } = await mount([files({ files: { waiting: 1, missed: 12 }, quietHours: { start: '22:00', end: '07:00' } })], { [LEAD]: ['/Users/me/Downloads'] });
    await click('[data-bot-routine="r-files0001"] button');
    expect($('[data-files-routine-missed]').textContent).toContain('12 files came while wmux was not watching.');
    expect($('[data-files-routine-waiting]').textContent).toBe('1 file waits for the bot.');
    expect(box.querySelector('[data-routine-run]')).toBeNull();
    await click('[data-files-routine-start]');
    expect(routineOwner).toHaveBeenCalledWith('run', LEAD, 'r-files0001');
    await click('[data-routine-edit]');
    await fill('[data-files-routine-prompt]', 'Sort them by year.');
    await click('[data-files-routine-save]');
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ routineId: 'r-files0001', title: 'Sort bills', prompt: 'Sort them by year.', quietHours: { start: '22:00', end: '07:00' }, schedule: { kind: 'files', folder: '/Users/me/Downloads', endings: ['pdf'] } }));
  });

  it('says in plain words why its folder cannot be read; one a bot made has no Edit, a paused one no start', async () => {
    await mount([files({ files: { waiting: 0, missed: 0, trouble: 'refused' }, author: undefined }), files({ id: 'r-files0002', state: 'paused', paused: { reason: 'owner', at: 1 }, files: { waiting: 0, missed: 2 } })], { [LEAD]: ['/Users/me/Downloads'] });
    await click('[data-bot-routine="r-files0001"] button');
    expect($('[data-files-routine-trouble]').textContent).toContain('System Settings');
    expect(box.querySelector('[data-routine-edit]')).toBeNull();
    await click('[data-bot-routine="r-files0002"] button');
    expect($('[data-files-routine-missed]')).toBeTruthy();
    expect(box.querySelector('[data-files-routine-start]')).toBeNull();
  });

  it('its row says the folder, the endings and whether the folder can be read', () => {
    expect(routineScheduleText(files().schedule)).toBe('New pdf files in Downloads');
    expect(routineScheduleText({ kind: 'files', folder: 'C:\\Users\\me\\In' })).toBe('New files in In');
    expect(routineStateText(files())).toBe('Active');
    expect(routineStateText(files({ files: { waiting: 0, missed: 0, trouble: 'gone' } }))).toBe('Folder cannot be read now');
    expect([parseEndings(''), parseEndings('PDF; .pdf jpg'), parseEndings('../x')]).toEqual([[], ['pdf', 'jpg'], null]);
    // These would mean every file.
    expect(['.', '*.', '*', 'pdf, .', ' , '].map(parseEndings)).toEqual([null, null, null, null, []]);
  });
});
