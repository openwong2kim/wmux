// @vitest-environment jsdom
// The work folder on a bot's page (its path, Open folder, the kept versions
// with Restore), what a drop on the chat says, and the setting for its place.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BotWorkFolderView } from '../../../../shared/botWorkFolder';
import { BotRootSetting } from '../../Settings/BotRootSetting';
import { WorksIn } from '../WorksIn';
import { BotWorkFolder, KEPT_PAGE, putDrop, type BotWorkFolderPort } from '../BotWorkFolder';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const BOT = 'bot-0000000a';
const t = (key: string, vars?: Record<string, string | number>) => (vars ? `${key} ${Object.values(vars).join(' ')}` : key);
const Row = ({ label, children }: { label: string; children: React.ReactNode }) => <div data-row={label}>{children}</div>;
let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  delete (globalThis as { electronAPI?: unknown }).electronAPI;
});
const $ = (sel: string) => host.querySelector(sel) as HTMLElement | null;

function fakePort(view: Partial<Extract<BotWorkFolderView, { ok: true }>> = {}, over: Partial<BotWorkFolderPort> = {}): BotWorkFolderPort {
  return {
    available: true,
    read: async () => ({ ok: true, available: true, path: '/h/wmux/bots/Desk', kept: [], ...view }),
    open: vi.fn(async () => ({ ok: true as const })),
    put: vi.fn(async () => ({ ok: true as const, put: ['a.pdf'], refused: [] })),
    restore: vi.fn(async () => ({ ok: true as const })),
    ...over,
  };
}

describe('BotWorkFolder', () => {
  it('shows nothing for a bot that keeps no files', async () => {
    await act(async () => root.render(<BotWorkFolder botId={BOT} name="Desk" t={t} Row={Row} port={fakePort({ available: false })} />));
    expect(host.innerHTML).toBe('');
  });

  it('shows the path, or that there is none yet, and opens it', async () => {
    const port = fakePort();
    await act(async () => root.render(<BotWorkFolder botId={BOT} name="Desk" t={t} Row={Row} port={port} />));
    expect($('[data-bot-work-folder]')?.textContent).toContain('/h/wmux/bots/Desk');
    expect($('[data-bot-kept-files]')).toBeNull();
    await act(async () => $('[data-testid="bot-work-folder-open"]')!.click());
    expect(port.open).toHaveBeenCalledWith(BOT);
    await act(async () => root.render(<BotWorkFolder key="none" botId={BOT} name="Desk" t={t} Row={Row} port={fakePort({ path: null })} />));
    expect($('[data-bot-work-folder]')?.textContent).toContain('bots.folder.none');
    // Where it will be, when main can say.
    await act(async () => root.render(<BotWorkFolder key="next" botId={BOT} name="Desk" t={t} Row={Row} port={fakePort({ path: null }, { preview: async (n) => ({ ok: true, path: `~/wmux/bots/${n}` }) })} />));
    expect($('[data-bot-work-folder]')?.textContent).toContain('~/wmux/bots/Desk');
  });

  it('says that the folder could not be read, and tries again', async () => {
    const read = vi.fn<BotWorkFolderPort['read']>(async () => ({ ok: true, available: true, path: '/h/wmux/bots/Desk', kept: [] }));
    read.mockRejectedValueOnce(new Error('EACCES')).mockResolvedValueOnce({ ok: false, error: 'no' });
    await act(async () => root.render(<BotWorkFolder botId={BOT} name="Desk" t={t} Row={Row} port={fakePort({}, { read })} />));
    for (let i = 0; i < 2; i++) {
      expect($('[role="alert"]')?.textContent).toBe('bots.folder.unread');
      await act(async () => $('[data-testid="bot-work-folder-retry"]')!.click());
    }
    expect($('[data-bot-work-folder]')?.textContent).toContain('/h/wmux/bots/Desk');
  });

  it('lists kept versions a page at a time and puts one back; a refusal is said', async () => {
    const kept = Array.from({ length: KEPT_PAGE + 2 }, (_, i) => ({ id: `k${i}`, path: `f${i}.md`, size: 1, at: Date.now() }));
    const port = fakePort({ kept });
    await act(async () => root.render(<BotWorkFolder botId={BOT} name="Desk" t={t} Row={Row} port={port} />));
    expect(host.querySelectorAll('[data-bot-kept-file]')).toHaveLength(KEPT_PAGE);
    await act(async () => $('[data-testid="bot-kept-more"]')!.click());
    expect(host.querySelectorAll('[data-bot-kept-file]')).toHaveLength(KEPT_PAGE + 2);
    await act(async () => $('[data-testid="bot-kept-restore-k1"]')!.click());
    expect(port.restore).toHaveBeenCalledWith({ botId: BOT, id: 'k1' });
    expect($('[role="status"]')?.textContent).toBe('bots.folder.restored f1.md');
    vi.mocked(port.restore).mockResolvedValueOnce({ ok: false, error: 'It is a link.' });
    await act(async () => $('[data-testid="bot-kept-restore-k2"]')!.click());
    expect($('[role="alert"]')?.textContent).toBe('It is a link.');
  });
});

it('a drop is named by its token, never by a path, and what happened is said', async () => {
  const port = fakePort();
  const drop = (p: BotWorkFolderPort, token: string | null = 'tok') => putDrop(BOT, 'Desk', async () => token, t, p);
  expect(await drop(port)).toEqual({ message: 'bots.folder.put Desk a.pdf', level: 'info' });
  expect(port.put).toHaveBeenCalledWith({ botId: BOT, token: 'tok' });
  expect(await drop(port, null)).toMatchObject({ level: 'error' });
  expect(await drop(fakePort({}, { put: async () => ({ ok: true, put: [], refused: [{ name: 'big.iso', reason: 'size' }] }) }))).toEqual({ message: 'bots.folder.refused.size big.iso', level: 'error' });
  // Some went in, some did not: both are said.
  expect(await drop(fakePort({}, { put: async () => ({ ok: true, put: ['a.pdf'], refused: [{ name: 'b', reason: 'folder' }] }) }))).toEqual({ message: 'bots.folder.put Desk a.pdf bots.folder.refused.folder b', level: 'error' });
  expect(await drop(fakePort({}, { put: async () => { throw new Error('gone'); } }))).toMatchObject({ level: 'error' });
  // What was dropped beyond what main listed counts too.
  const left = Array.from({ length: 4 }, (_, i) => ({ name: `f${i}`, reason: 'count' as const }));
  expect((await drop(fakePort({}, { put: async () => ({ ok: true, put: [], refused: left, more: 7 }) })))?.message).toContain('bots.folder.refused.more 8');
});

it('the place of the folders: Use default only once another was picked; a refusal keeps the path', async () => {
  const chooseRoot = vi.fn(async () => ({ ok: true as const, path: '/d/wmux-bots', chosen: true }));
  const wf = { root: async () => ({ ok: true, path: '/h/wmux/bots', chosen: false }), chooseRoot, resetRoot: vi.fn(async () => ({ ok: false, error: 'No.' })) };
  (globalThis as { electronAPI?: unknown }).electronAPI = { factory: { workFolder: wf } };
  await act(async () => root.render(<BotRootSetting t={t} disabled={false} />));
  expect(host.textContent).toContain('/h/wmux/bots');
  expect($('[data-testid="bot-root-reset"]')).toBeNull();
  await act(async () => $('[data-testid="bot-root-choose"]')!.click());
  expect(host.textContent).toContain('/d/wmux-bots');
  await act(async () => $('[data-testid="bot-root-reset"]')!.click());
  expect($('[role="alert"]')?.textContent).toBe('No.');
  expect(host.textContent).toContain('/d/wmux-bots');
  // A form that says where a new bot works follows the new place.
  const preview = vi.fn(async () => ({ ok: true as const, path: `/p${preview.mock.calls.length}` }));
  const port = { preview };
  await act(async () => root.render(<><BotRootSetting key="with-form" t={t} disabled={false} /><WorksIn name="Ada" t={t} port={port} /></>));
  expect(host.textContent).toContain('/p1');
  await act(async () => $('[data-testid="bot-root-choose"]')!.click());
  expect(host.textContent).toContain('/p2');
  // A saved place that cannot be read: Use default is there to mend it.
  Object.assign(wf, { root: async () => ({ ok: false, error: 'Unreadable.', resettable: true }), resetRoot: async () => ({ ok: true, path: '/h/wmux/bots', chosen: false }) });
  await act(async () => root.render(<BotRootSetting key="unreadable" t={t} disabled={false} />));
  await act(async () => $('[data-testid="bot-root-reset"]')!.click());
  expect(host.textContent).toContain('/h/wmux/bots');
  expect($('[data-testid="bot-root-reset"]')).toBeNull();
});

it('says where a new bot works, for the name as it is typed; a late answer for an older name is dropped', async () => {
  const answers = new Map<string, (r: { ok: true; path: string }) => void>();
  const preview = vi.fn((n: string) => new Promise<{ ok: true; path: string }>((done) => { answers.set(n, done); }));
  const port = { preview };
  await act(async () => root.render(<WorksIn name="Ad" t={t} port={port} />));
  await act(async () => root.render(<WorksIn name="Ada" t={t} port={port} />));
  await act(async () => answers.get('Ada')!({ ok: true, path: '~/wmux/bots/Ada' }));
  await act(async () => answers.get('Ad')!({ ok: true, path: '~/wmux/bots/Ad' }));
  expect(host.textContent).toBe('bots.folder.worksIn~/wmux/bots/Ada');
  await act(async () => root.render(<WorksIn name={null} t={t} port={port} />));
  await act(async () => answers.get('')!({ ok: true, path: '~/wmux/bots' }));
  expect(host.textContent).toBe('bots.folder.worksInOwn~/wmux/bots');
});
