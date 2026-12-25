// @vitest-environment jsdom
// What a bot proposes in connected folders, as the owner sees and answers it.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { FolderChangeStepView, FolderChangeView } from '../../../../shared/botFolderChange';
import type { RoomCard } from '../../../../shared/room';
import { FolderChangeAnswers, FolderChangesOpen, plainName, reasonText, sizeText, stepGroups, type FolderChangePort } from '../FolderChange';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const t = (k: string, v?: Record<string, string | number>) => (v ? `${k}${JSON.stringify(v)}` : k);
let host: HTMLElement;
let root: Root;
beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});
const $ = (sel: string) => host.querySelector(sel) as HTMLElement | null;
const click = (id: string) => act(async () => $(`[data-testid="${id}"]`)?.click());

const step = (over: Partial<FolderChangeStepView> = {}): FolderChangeStepView => ({ op: 'move', from: '/h/Downloads/a.pdf', to: '/h/Documents/Bills/a.pdf', fromFolder: '~/Downloads', toFolder: '~/Documents/Bills', size: 24_000, newFolder: true, outside: false, runs: false, done: false, ...over });
const change = (over: Partial<FolderChangeView> = {}): FolderChangeView => ({ id: 'chg-00000000000000aa', botId: 'bot-0000000a', at: 1, state: 'pending', outside: false, hash: 'h1', canFinish: false, steps: [step()], ...over });
const card = (over: Partial<RoomCard> = {}) => ({ version: 1, id: 'c1', seq: 4, workspaceId: 'ws1', threadId: 'dm:bot-0000000a', kind: 'folder_change', at: 1, actor: { kind: 'system' }, title: 'x', state: 'open', refs: { folderChangeId: 'chg-00000000000000aa' }, ...over }) as RoomCard;
const make = (v: FolderChangeView, over: Partial<FolderChangePort> = {}) => {
  const p = { get: vi.fn(async () => ({ ok: true as const, change: v })), approve: vi.fn(async () => ({ ok: true as const, change: { ...v, state: 'applied' as const, undoUntil: 5 } })), deny: vi.fn(async () => ({ ok: true as const, change: { ...v, state: 'denied' as const } })), finish: vi.fn(), putBack: vi.fn(async () => ({ ok: true as const, change: { ...v, state: 'undone' as const } })), show: vi.fn(async () => ({ ok: true as const })), open: vi.fn(), dismiss: vi.fn(async () => ({ ok: true as const })), ...over };
  return p as unknown as FolderChangePort & typeof p;
};
const show = (port: FolderChangePort, props: { readOnly?: boolean; card?: RoomCard } = {}) => act(async () => root.render(<FolderChangeAnswers card={props.card ?? card()} t={t} port={port} readOnly={props.readOnly} />));

it('writes out what does not show in a name, and leaves plain names and other scripts as they are', () => {
  expect(plainName('bill\u202Efdp.exe')).toBe('bill[U+202E]fdp.exe');
  expect(plainName('a\u00a0b\u200b.txt')).toBe('a[U+00A0]b[U+200B].txt');
  expect(plainName('a    .pdf ')).toBe('a[U+0020][U+0020][U+0020] .pdf[U+0020]');
  expect(plainName('a\u2800b\u034fc\ufe0f')).toBe('a[U+2800]b[U+034F]c[U+FE0F]');
  for (const n of ['/h/Meine Rechnungen/über.pdf', '한글 자료.xlsx', '見積 (2).pdf']) expect(plainName(n)).toBe(n);
  expect([sizeText(12), sizeText(2_400), sizeText(24_000), sizeText(999_900), sizeText(100_000_000)]).toEqual(['12 B', '2.4 KB', '24 KB', '1 MB', '100 MB']);
  expect(stepGroups([step(), step({ to: 'C:\\Docs\\x.txt', toFolder: 'C:\\Docs' }), step({ to: '/h/Documents/Bills/b.pdf' })]).map((g) => [g.folder, g.rows.map((r) => r.index)])).toEqual([['~/Documents/Bills', [0, 2]], ['C:\\Docs', [1]]]);
});

it('shows outside text first, whole paths, the flags, and the bot\'s words last; Approve sends back what was shown', async () => {
  const port = make(change({ outside: true, why: 'routine', reason: 'to tidy up', steps: [step({ from: '/h/Downloads/x.dmg', to: '/h/Documents/Bills/tool.dmg', runs: true, alike: 'too1.dmg', outside: true })] }));
  await show(port);
  const text = host.textContent ?? '';
  const order = ['room.folderChange.outside.routine', 'room.folderChange.countRuns{"count":1} · room.folderChange.countAlike{"count":1}', '~/Documents/Bills', 'room.folderChange.newFolder', 'tool.dmg', '~/Downloads', 'x.dmg', 'DMG', 'room.folderChange.runs', 'too1.dmg', 'room.folderChange.stepOutside', 'to tidy up', 'room.folderChange.deny', 'room.folderChange.approve'].map((w) => text.indexOf(w));
  expect(order.every((n) => n >= 0)).toBe(true);
  expect([...order].sort((a, b) => a - b)).toEqual(order);
  expect(host.querySelector('a')).toBeNull();
  await click('folder-step-show');
  expect(port.show).toHaveBeenCalledWith({ id: 'chg-00000000000000aa', step: 0 });
  await click('folder-change-approve');
  expect(port.approve).toHaveBeenCalledWith({ id: 'chg-00000000000000aa', hash: 'h1' });
  expect($('[data-folder-change-state]')?.dataset.folderChangeState).toBe('applied');
  await click('folder-change-undo');
  expect(port.putBack).toHaveBeenCalledTimes(1);
});

it('says a reason in the owner\'s language, by its code; one it does not know as main says it', () => {
  expect(reasonText(t, { code: 'changed' }, 'it was changed since', 'a.pdf')).toBe('room.folderChange.why.changed{"mb":200}');
  // About another name than the file it stands under.
  expect(reasonText(t, { code: 'beside', name: 'a (before).pdf' }, 'x', 'a.pdf')).toBe('\u2068a (before).pdf\u2069: room.folderChange.why.beside{"mb":200}');
  expect(reasonText(t, { code: 'taken', name: 'a.pdf', at: 'a.pdf' }, 'x')).toBe('\u2068a.pdf\u2069: room.folderChange.why.taken{"mb":200}');
  expect(reasonText(t, { code: 'EPERM' }, 'x')).toContain('why.denied');
  expect([reasonText(t, { code: 'EXYZ' }, 'the system said EXYZ'), reasonText(t, undefined, 'the drive is full')]).toEqual(['the system said EXYZ', 'the drive is full']);
});

it('says why once: under the file where it stopped, and below only where', async () => {
  const stopped = change({ state: 'stopped', message: 'a.pdf: it was changed since', messageCode: { code: 'changed', at: 'a.pdf' }, steps: [step({ why: 'it was changed since', whyCode: { code: 'changed' } })] });
  await show(make(stopped));
  expect($('[data-folder-step-why]')?.textContent).toContain('why.changed');
  expect($('[data-folder-change-message]')?.textContent).toBe('room.folderChange.state.stoppedAt{"name":"\u2068a.pdf\u2069"}');
  // Of no file: it is said below.
  await show(make(change({ state: 'stopped', message: 'the drive does not answer', messageCode: { code: 'timeout' } })), { card: card({ changedSeq: 9 }) });
  expect($('[data-folder-change-message]')?.textContent).toContain('why.timeout');
  await show(make(change({ state: 'pending' }), { approve: vi.fn(async () => ({ ok: false as const, error: 'x', code: 'busy' })) }), { card: card({ changedSeq: 10 }) });
  await click('folder-change-approve');
  expect($('[role="alert"]')?.textContent).toContain('why.busy');
});

it('files for the Trash stand last, by the folder they are in, said in words and counted first', async () => {
  const away = step({ op: 'trash', from: '/h/Documents/Bills/old.pdf', to: '/h/Documents/Bills/old.pdf', newFolder: false });
  await show(make(change({ steps: [away, step()] })));
  expect([...host.querySelectorAll('[data-folder-change-group]')].map((g) => [(g as HTMLElement).dataset.folderChangeGroup, g.querySelector('[data-folder-step-name]')?.textContent])).toEqual([['stay', 'a.pdf'], ['trash', 'old.pdf']]);
  expect($('[data-folder-change-counts]')?.textContent).toBe('room.folderChange.countTrash{"count":1}');
  await show(make(change({ state: 'applied', undoUntil: 5, steps: [{ ...away, done: true }] })), { card: card({ changedSeq: 6 }) });
  expect($('[data-testid="folder-step-show"]')).toBeNull();
  expect(host.textContent).toContain('undoHintTrash');
  expect([$('[data-folder-change-unseen]'), $('[data-folder-change-synced]')]).toEqual([null, null]);
  const release = vi.fn(async () => ({ ok: false as const, error: 'x' }));
  await show(make(change({ state: 'applied', undoUntil: 5, synced: true, steps: [{ ...away, done: true, unseen: 'copy' }, { ...away, to: '/h/b.pdf', done: true, unseen: 'copy' }] }), { release }), { card: card({ changedSeq: 7 }) });
  expect([$('[data-folder-change-unseen]')?.textContent, $('[data-folder-change-synced]')?.textContent]).toEqual(['room.folderChange.unseen.copy', 'room.folderChange.synced']);
  expect(host.querySelectorAll('[data-folder-change-unseen]')).toHaveLength(1);
  await click('folder-change-release');
  expect(release).toHaveBeenCalledWith('chg-00000000000000aa');
});

it('paused, nothing is approved or finished, but what stopped can be put back', async () => {
  await show(make(change()), { readOnly: true });
  expect($('[data-testid="folder-change-approve"]')).toBeNull();
  const port = make(change({ state: 'stopped', canFinish: true, message: 'the drive is full' }));
  await show(port, { readOnly: true, card: card({ changedSeq: 5 }) });
  expect($('[data-testid="folder-change-finish"]')).toBeNull();
  expect($('[data-folder-change-message]')?.textContent).toContain('the drive is full');
  await click('folder-change-putBack');
  expect(port.putBack).toHaveBeenCalled();
});

it('reads the change again when its card changes, says a refusal, and that an old one is gone', async () => {
  const port = make(change(), { deny: vi.fn(async () => ({ ok: false as const, error: 'it is not waiting any more' })) });
  await show(port);
  await click('folder-change-deny');
  expect($('[role="alert"]')?.textContent).toBe('it is not waiting any more');
  vi.mocked(port.get).mockResolvedValue({ ok: true, change: change({ state: 'replaced' }) });
  await show(port, { card: card({ changedSeq: 9, state: 'resolved' }) });
  expect($('[data-folder-change-message]')?.textContent).toBe('room.folderChange.state.replaced');
  // Not read now is not gone.
  vi.mocked(port.get).mockResolvedValueOnce({ ok: false, error: 'could not be read' } as never);
  await show(port, { card: card({ changedSeq: 10 }) });
  expect($('[data-folder-change-gone]')).toBeNull();
  expect($('[role="alert"]')?.textContent).toBe('could not be read');
  await click('folder-change-again');
  expect($('[data-folder-change-message]')?.textContent).toBe('room.folderChange.state.replaced');
  vi.mocked(port.get).mockResolvedValue({ ok: false, error: 'x', gone: true } as never);
  await show(port, { card: card({ changedSeq: 11, state: 'resolved' }) });
  expect($('[data-folder-change-gone]')).not.toBeNull();
});

it('Settings lists what stopped, of a removed bot too, and records that cannot be read; nothing when there is none', async () => {
  const open = vi.fn(async () => ({ ok: true as const, changes: [{ ...change({ state: 'stopped' }), bot: null }], unreadable: [{ id: 'chg-00000000000000dd', path: '/w/chg-00000000000000dd' }] }));
  const port = make(change(), { open });
  const wrap = (c: React.ReactNode) => <section>{c}</section>;
  await act(async () => root.render(<FolderChangesOpen t={t} port={port} wrap={wrap} />));
  expect(host.textContent).toContain('room.folderChange.removedBot');
  expect(host.textContent).toContain('/w/chg-00000000000000dd');
  open.mockResolvedValue({ ok: true, changes: [], unreadable: [] });
  await click('folder-change-dismiss');
  expect(port.dismiss).toHaveBeenCalledWith('chg-00000000000000dd');
  expect(host.innerHTML).toBe('');
});

it('says of how many files there is a copy, on a stopped card too, and does not promise the others back', async () => {
  const gone = step({ op: 'trash', done: true, unseen: 'gone' });
  const steps = [step({ op: 'trash', done: true, unseen: 'copy', size: 0 }), gone];
  await show(make(change({ state: 'applied', undoUntil: 5, steps })));
  expect([...host.querySelectorAll('[data-folder-change-unseen]')].map((e) => e.textContent)).toEqual(['copy', 'gone'].map((u) => `room.folderChange.unseen.some{"count":1,"total":2,"text":"room.folderChange.unseen.${u}"}`));
  expect(host.textContent).toContain('undoHintGone');
  // Also the copy of an empty file can be deleted.
  expect($('[data-testid="folder-change-release"]')).not.toBeNull();
  await show(make(change({ state: 'stopped', message: 'x', steps: [gone] })), { card: card({ changedSeq: 9 }) });
  expect($('[data-folder-change-unseen]')?.textContent).toBe('room.folderChange.unseen.gone');
});
