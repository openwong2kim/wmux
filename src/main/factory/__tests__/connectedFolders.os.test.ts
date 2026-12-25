// @wmux-lane integration -- real files, links and a child process that looks at them
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConnectedFolder } from '../../../shared/botConnectedFolder';
import type { BotProfile } from '../../../shared/bot';
import { BotFileRecords, contentHash } from '../botFileRecords';
import { checkConnectedSearch, closedNameOf, connectedDenyRules, decideConnectedRead, deepest, isDownloads, noteCoveredFolders, placeRefusal, type ConnectedContext, type PlaceContext } from '../connectedFolders';
import { connectedFolderHandlers } from '../connectedFolderOwner';
import { __resetConversationMarksForTesting, noteFoldersShown, noteConversationSaved, setConversationMarkSaver, startConversation } from '../conversationMarks';
import { LookAroundStore } from '../lookAround';
import { setWakeQueue } from '../wakeQueue';
import { handleLookSuggest } from '../../pipe/handlers/look.rpc';
import { __folderProbesWaitingForTesting, __resetFolderProbeForTesting, probeFolder } from '../folderProbe';

const BOT = 'bot-0000000a';
let dir: string;
let folder: ConnectedFolder;
let list: ConnectedFolder[];
let ctx: ConnectedContext;
let records: BotFileRecords;
const mark = vi.fn(async () => undefined);
const note = vi.fn(async () => undefined);

const put = (rel: string, text = 'words'): string => {
  const p = path.join(dir, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
  return p;
};
/** `text` is content the records hold as outside text. */
const marked = (text: string): void => {
  const root = path.join(dir, 'bots', 'Desk');
  fs.mkdirSync(root, { recursive: true });
  const abs = path.join(root, 'w.md');
  const call = records.writing(BOT, 'w.md', abs, { outside: true, content: text });
  fs.writeFileSync(abs, text);
  records.ended(BOT, 'w.md', abs, call!, 'done');
};

beforeEach(() => {
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-conn-')));
  fs.mkdirSync(path.join(dir, 'docs'));
  folder = { path: path.join(dir, 'docs'), access: 'ask' };
  list = [folder];
  records = new BotFileRecords(path.join(dir, 'data'));
  mark.mockClear();
  note.mockClear();
  ctx = { botId: BOT, records, now: () => list, closed: () => [path.join(dir, 'docs', 'wmux-bots')], enabled: () => true, reads: () => ({ wake: 'w1' }), mark, note };
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});
const read = (p: string, c = ctx) => decideConnectedRead('Read', { file_path: p }, folder, c);

describe('a read in a connected folder', () => {
  it('is allowed by its real path, noted first, and marks nothing', async () => {
    const p = put('docs/a/list.md');
    expect(await read(p)).toEqual({ ok: true, input: { file_path: p } });
    expect(note).toHaveBeenCalledWith(BOT, ['connectedRead'], [folder.path]);
    expect(mark).not.toHaveBeenCalled();
    expect(await decideConnectedRead('Grep', { pattern: 'x', path: folder.path }, folder, ctx)).toMatchObject({ ok: true });
    expect(await decideConnectedRead('Glob', { pattern: '**/*', path: folder.path }, folder, ctx)).toMatchObject({ ok: true });
    expect(await decideConnectedRead('Glob', { pattern: '../*', path: folder.path }, folder, ctx)).toMatchObject({ ok: false });
    expect(await read(folder.path)).toMatchObject({ ok: false });
    expect(await read(path.join(folder.path, 'none.md'))).toMatchObject({ ok: false, reason: expect.stringContaining('not there') });
  });

  it('is refused for closed names, for what leads out, and for another bot\'s folder', async () => {
    const out = put('elsewhere/x.md');
    for (const rel of ['.env', '.hidden/a.md', 'a/id_rsa', 'Vault.KDBX', 'my Passwords.csv']) expect(await read(put(`docs/${rel}`)), rel).toMatchObject({ ok: false, reason: expect.stringContaining('closed') });
    expect(await read(`${folder.path}/../elsewhere/x.md`)).toMatchObject({ ok: false });
    if (process.platform !== 'win32') {
      fs.symlinkSync(out, path.join(folder.path, 'link.md'));
      fs.symlinkSync(put('docs/.secret'), path.join(folder.path, 'plain.md'));
      expect(await read(path.join(folder.path, 'link.md'))).toMatchObject({ ok: false, reason: expect.stringContaining('outside the folder') });
      expect(await read(path.join(folder.path, 'plain.md'))).toMatchObject({ ok: false, reason: expect.stringContaining('closed') });
    }
    expect(await read(put('docs/wmux-bots/Other/a.md'))).toMatchObject({ ok: false, reason: expect.stringContaining('work folders') });
    // The bot's own is read by its own path alone, a link to it included.
    expect(await read(put('docs/wmux-bots/Desk/mine.md'))).toMatchObject({ ok: false });
    if (process.platform !== 'win32') {
      fs.symlinkSync(path.join(folder.path, 'wmux-bots', 'Desk', 'mine.md'), path.join(folder.path, 'to-mine.md'));
      expect(await read(path.join(folder.path, 'to-mine.md'))).toMatchObject({ ok: false, reason: expect.stringContaining('work folders') });
    }
    expect(note).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === 'win32')('is refused once the folder is a link to somewhere else', async () => {
    const p = put('docs/a.md');
    put('elsewhere/a.md');
    fs.renameSync(folder.path, path.join(dir, 'moved'));
    fs.symlinkSync(path.join(dir, 'elsewhere'), folder.path);
    expect(await read(p)).toMatchObject({ ok: false, reason: expect.stringContaining('connect it again') });
  });

  it('is asked about again after every wait: disconnected, switched off, another turn', async () => {
    const p = put('docs/a.md');
    let wake = 'w1';
    let on = true;
    const slow = (after: () => void): ConnectedContext => ({ ...ctx, enabled: () => on, reads: () => (wake ? { wake } : null), probe: (async (q: never) => { const r = await probeFolder(q); after(); return r; }) as typeof probeFolder });
    expect(await read(p, slow(() => { list = []; }))).toMatchObject({ ok: false, reason: expect.stringContaining('disconnected') });
    list = [folder];
    expect(await read(p, slow(() => { on = false; }))).toMatchObject({ ok: false });
    on = true;
    expect(await read(p, slow(() => { wake = 'w2'; }))).toMatchObject({ ok: false });
    wake = '';
    expect(await read(p, slow(() => undefined))).toMatchObject({ ok: false, reason: expect.stringContaining('a turn the owner started') });
    expect(note).not.toHaveBeenCalled();
  });

  it('that cannot be noted or marked does not run', async () => {
    const p = put('docs/a.md');
    expect(await read(p, { ...ctx, note: async () => { throw new Error('disk'); } })).toMatchObject({ ok: false });
    list = [{ ...folder, outside: true }];
    expect(await read(p, { ...ctx, mark: async () => { throw new Error('disk'); } })).toMatchObject({ ok: false });
  });

  it('leaves on the conversation a rule the owner set while it was being saved, by either way in', async () => {
    const p = put('docs/a.md');
    const change = { note: vi.fn(async () => { list = [{ ...folder, noSearch: true, outside: true }]; }), mark };
    for (const go of [() => read(p, { ...ctx, ...change }), () => noteCoveredFolders(folder.path, { ...ctx, ...change })]) {
      list = [folder];
      change.note.mockClear();
      mark.mockClear();
      await go();
      expect(change.note.mock.calls).toEqual([[BOT, ['connectedRead'], [folder.path]], [BOT, ['connectedRead', 'noSearch'], [folder.path]]]);
      expect(mark).toHaveBeenCalledTimes(1);
    }
  });

  it('names the bot\'s own repository for what is read in it, and the folder around it for the rest', async () => {
    const repo = path.join(folder.path, 'app');
    await noteCoveredFolders(path.join(repo, 'src', 'a.ts'), { ...ctx, repo });
    expect(note).toHaveBeenLastCalledWith(BOT, ['connectedRead'], [repo]);
    await noteCoveredFolders(folder.path, { ...ctx, repo });
    expect(note).toHaveBeenLastCalledWith(BOT, ['connectedRead'], [folder.path]);
    await noteCoveredFolders(path.join(folder.path, 'app2'), { ...ctx, repo });
    expect(note).toHaveBeenLastCalledWith(BOT, ['connectedRead'], [folder.path]);
  });

  it('marks where the owner said so, and where the content is known as outside text', async () => {
    marked('from the web');
    expect(await read(put('docs/moved.md', 'from the web'))).toMatchObject({ ok: true });
    expect(mark).toHaveBeenCalledTimes(1);
    expect(await read(put('docs/same-size.md', 'from the wXb'))).toMatchObject({ ok: true });
    expect(mark).toHaveBeenCalledTimes(1);
    list = [{ ...folder, outside: true, noSearch: true }];
    expect(await decideConnectedRead('Glob', { pattern: '*', path: folder.path }, folder, ctx)).toMatchObject({ ok: true });
    expect(mark).toHaveBeenCalledTimes(2);
    expect(note).toHaveBeenLastCalledWith(BOT, ['connectedRead', 'noSearch'], [folder.path]);
  });

  it('never waits for a drive that does not answer, and lets it be for a while', async () => {
    __resetFolderProbeForTesting();
    const started = Date.now();
    const look = (root: string, ms?: number) => probeFolder({ op: 'look', root, target: root, sizes: [] }, ms);
    expect(await look(dir, 1)).toEqual({ ok: false, code: 'timeout' });
    expect(await look(dir)).toEqual({ ok: false, code: 'timeout' });
    expect(Date.now() - started).toBeLessThan(2_000);
    // Another folder answers as before, more asks at once than there may be processes too.
    expect((await Promise.all(Array.from({ length: 7 }, () => look(folder.path)))).every((r) => r.ok)).toBe(true);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000);
    expect(await look(dir)).toMatchObject({ ok: true });
    vi.mocked(Date.now).mockRestore();
    // Nor does one that only waited its turn stay in line once its time is up.
    const many = Array.from({ length: 9 }, () => look(folder.path, 1));
    expect(__folderProbesWaitingForTesting(folder.path)).toBeGreaterThan(0);
    await Promise.all(many);
    expect(__folderProbesWaitingForTesting(folder.path)).toBe(0);
    __resetFolderProbeForTesting();
    // A check of many files that took too long does not close the folder.
    expect(await probeFolder({ op: 'files', root: folder.path, paths: [], sizes: [] }, 1)).toEqual({ ok: false, code: 'timeout' });
    expect(await look(folder.path)).toMatchObject({ ok: true });
    expect(await read(put('docs/a.md'), { ...ctx, probe: (async () => ({ ok: false, code: 'timeout' })) as unknown as typeof probeFolder })).toMatchObject({ ok: false, reason: expect.stringContaining('does not answer') });
  });
});

describe('a search result from a connected folder', () => {
  const check = (response: unknown, one: string | null = null, c = ctx) => checkConnectedSearch(response, folder, { path: one ?? folder.path, file: one !== null }, c);
  const content = (...lines: string[]) => ({ mode: 'content', filenames: [], content: lines.join('\n'), numLines: lines.length });
  const failed = { ok: false, why: expect.stringContaining('could not be checked') };

  it('goes on as it is when every file it names may be read', async () => {
    const a = put('docs/a-1:b.md');
    const b = put('docs/c d.md');
    for (const r of [content(`${a}:3:see .env`, `${a}-4-x`, '--', `${b}:1:.bashrc-like`), { mode: 'files_with_matches', filenames: [a, b] }, { mode: 'count', filenames: [], content: `${a}:2` }, content()]) {
      const c = await check(r);
      expect(c.ok && c.response).toBe(r);
    }
    // One file was searched: its lines carry no name, and it was looked at before.
    expect(await check(content('1:words', '3-more'), a)).toMatchObject({ ok: true });
    expect(mark).not.toHaveBeenCalled();
  });

  it('leaves out what is closed: hidden, a key\'s, another bot\'s, what leads out', async () => {
    const a = put('docs/a.md');
    const hidden = put('docs/sub/.token', 'dummy');
    const other = put('docs/wmux-bots/Other/n.md');
    const r = await check(content(`${a}:1:x`, `${hidden}:1:dummy`, `${hidden}-2-dummy`, `${other}:1:dummy`));
    expect(r).toMatchObject({ ok: true, response: { mode: 'content', filenames: [], numLines: 2 } });
    const said = (r as { response: { content: string } }).response.content;
    expect(said).toContain(`${a}:1:x`);
    expect(said).not.toContain('dummy');
    expect(await check({ mode: 'files_with_matches', numFiles: 3, filenames: [a, hidden, other] })).toEqual({ ok: true, response: { mode: 'files_with_matches', numFiles: 1, filenames: [a] } });
    if (process.platform !== 'win32') {
      const link = path.join(folder.path, 'link.md');
      fs.symlinkSync(put('elsewhere/x.md'), link);
      expect(await check({ filenames: [link], numFiles: 1 })).toMatchObject({ response: { filenames: [] } });
      // Two names fit the line, one of them closed.
      put('docs/sub/.token-9', 'x');
      expect(JSON.stringify(await check(content(`${hidden}-9-dummy`)))).not.toContain('dummy');
    }
  });

  it('is withheld with a line of no known file, and when it cannot be checked', async () => {
    const a = put('docs/a.md');
    expect(await check(content(`${a}:1:x`, 'who knows'))).toEqual(failed);
    expect(await check(content(`${path.join(folder.path, 'gone.md')}:1:x`))).toEqual(failed);
    expect(await check(null)).toEqual(failed);
    // Lines without a name are one searched file's, and nothing else's.
    expect(await check(content('1:words', '3-more'))).toEqual(failed);
    const throws = { ...ctx, probe: (async () => { throw new Error('x'); }) as unknown as typeof probeFolder };
    expect(await check(content(`${a}:1:x`), null, throws)).toEqual(failed);
  });

  it('marks the conversation for content known as outside text, or is withheld when that cannot be saved', async () => {
    marked('from the web');
    const lines = content(`${put('docs/m.md', 'from the web')}:1:from the web`);
    expect(await check(lines)).toMatchObject({ ok: true });
    expect(mark).toHaveBeenCalledTimes(1);
    expect(await check(lines, null, { ...ctx, mark: async () => { throw new Error('disk'); } })).toEqual(failed);
    // The bot's own file from the web, which the owner added a line to: known by
    // its path alone, so this way in leaves it out.
    const news = put('docs/wmux-bots/Desk/news.md', 'from the web\nand mine');
    expect(await check({ filenames: [news], numFiles: 1 })).toEqual({ ok: true, response: { filenames: [], numFiles: 0 } });
  });

  it('takes long lines of dashes: what is longer than a name can be is no path', async () => {
    const a = put('docs/a.md');
    const asked: number[] = [];
    const probe = (async (q: { paths: string[] }) => { asked.push(q.paths.length); return probeFolder(q as never); }) as unknown as typeof probeFolder;
    const lines = Array.from({ length: 60 }, (_, k) => `${a}:${k}:${'-'.repeat(3_000)}`);
    expect(await check(content(...lines), null, { ...ctx, probe })).toMatchObject({ ok: true });
    expect(asked[0]).toBeLessThan(20_000);
  });

  it('is withheld past its time', async () => {
    vi.useFakeTimers();
    try {
      const r = check(content(`${path.join(folder.path, 'a.md')}:1:x`), null, { ...ctx, probe: (() => new Promise(() => undefined)) as unknown as typeof probeFolder });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await r).toEqual(failed);
    } finally {
      vi.useRealTimers();
    }
  });
});

it('a file main put there with outside text marks the conversation by its place, after the owner changed it too, by Read, Grep and the repository\'s way', async () => {
  const records = new BotFileRecords(path.join(dir, 'data'));
  const p = put('docs/in/news.md', 'from the web');
  const own = put('docs/own.md', 'the owner\'s');
  expect(records.placeOutside(p, { hash: contentHash('from the web'), size: 12 })).toBe(true);
  fs.appendFileSync(p, ' and a line of mine');
  const c = { ...ctx, records };
  expect(await read(own, c)).toMatchObject({ ok: true });
  expect(mark).not.toHaveBeenCalled();
  expect(await read(p, c)).toMatchObject({ ok: true });
  expect(mark).toHaveBeenCalledTimes(1);
  expect(await checkConnectedSearch({ mode: 'files_with_matches', filenames: [p], numFiles: 1 }, folder, { path: folder.path, file: false }, c)).toMatchObject({ ok: true });
  expect(mark).toHaveBeenCalledTimes(2);
  // Also once the folder is disconnected.
  list = [];
  for (const [at, n] of [[own, 2], [p, 3], [folder.path, 4]] as const) {
    expect(await noteCoveredFolders(at, c)).toBeNull();
    expect(mark, at).toHaveBeenCalledTimes(n);
  }
  // Records that cannot be read mark everything.
  fs.writeFileSync(path.join(dir, 'data', 'factory', 'bot-files.json'), '{');
  expect(new BotFileRecords(path.join(dir, 'data')).placedOutside(own)).toBe(true);
});

it('a suggestion carries what its look had read by then: the folders, by either way in, and the note', async () => {
  const p = put('docs/a.md');
  setWakeQueue({ running: () => ({ id: 'w-look' }) } as never);
  const store = new LookAroundStore({ file: path.join(dir, 'look.json') });
  const note = `saved:${BOT}:${'a'.repeat(64)}`;
  let connected = [folder, { ...folder, path: path.join(dir, 'other') }];
  const suggest = (title: string) => handleLookSuggest({ title, why: 'w', ask: `do ${title}` }, { bot: { botId: BOT } } as never, { store: () => store, bot: () => ({ connected }) as never, wakeId: () => 'w-look', isLook: () => true });
  try {
    startConversation(BOT, { tainted: false, signedIn: false }, { ofWake: true });
    expect(suggest('before')).toMatchObject({ ok: true });
    // From a note of its own: known by where its words come from alone.
    noteFoldersShown(BOT, [note]);
    expect(suggest('remembered')).toMatchObject({ ok: true });
    list = [{ ...folder, noSearch: true }];
    const real = { ...ctx, note: undefined, mark: undefined };
    expect(await decideConnectedRead('Read', { file_path: p }, folder, real)).toMatchObject({ ok: true });
    expect(suggest('after')).toMatchObject({ ok: true });
    list = [{ ...folder, path: path.join(dir, 'other') }];
    expect(await noteCoveredFolders(dir, real)).toBeNull();
    expect(suggest('both')).toMatchObject({ ok: true });
    // Disconnected while the look runs: it adds nothing any more.
    connected = connected.slice(1);
    expect(suggest('late')).toMatchObject({ ok: false, message: expect.stringContaining('disconnected') });
    store.ended(BOT, 'w-look', 'done', 0);
    expect(store.suggestions(BOT).map((s) => s.from)).toEqual([undefined, [note], [note, folder.path], [note, folder.path, path.join(dir, 'other')]]);
    expect(store.suggestions(BOT).map((s) => [s.title, s.noSearch, s.folders])).toEqual([['before', undefined, undefined], ['remembered', undefined, undefined], ['after', true, [folder.path]], ['both', true, [folder.path, path.join(dir, 'other')]]]);
    await store.flush();
  } finally {
    setWakeQueue(null);
    __resetConversationMarksForTesting();
  }
});

it('a note whose save failed is saved again, also when an earlier save ended well meanwhile', async () => {
  const ends: Array<(ok: boolean) => void> = [];
  setConversationMarkSaver(() => new Promise((done, fail) => { ends.push((ok) => (ok ? done() : fail(new Error('disk')))); }));
  try {
    startConversation(BOT, { tainted: false, signedIn: false }, { id: 'main' });
    const first = noteConversationSaved(BOT, ['connectedRead']);
    const second = noteConversationSaved(BOT, ['noSearch']);
    ends[0](true);
    await first;
    ends[1](false);
    await expect(second).rejects.toThrow('disk');
    const again = noteConversationSaved(BOT, ['noSearch']);
    expect(ends).toHaveLength(3);
    ends[2](true);
    await again;
    await noteConversationSaved(BOT, ['noSearch']);
    expect(ends).toHaveLength(3);
  } finally {
    setConversationMarkSaver(null);
    __resetConversationMarksForTesting();
  }
});

it('a search of the repository that takes in connected folders leaves on the conversation what a read there does', async () => {
  expect(await noteCoveredFolders(path.join(dir, 'elsewhere'), ctx)).toBeNull();
  expect(note).not.toHaveBeenCalled();
  expect(await noteCoveredFolders(dir, ctx)).toBeNull();
  expect(note).toHaveBeenLastCalledWith(BOT, ['connectedRead'], [folder.path]);
  expect(mark).not.toHaveBeenCalled();
  list = [{ ...folder, outside: true, noSearch: true }];
  expect(await noteCoveredFolders(dir, ctx)).toBeNull();
  expect(note).toHaveBeenLastCalledWith(BOT, ['connectedRead', 'noSearch'], [folder.path]);
  expect(mark).toHaveBeenCalledTimes(1);
  expect(await noteCoveredFolders(dir, { ...ctx, note: async () => { throw new Error('disk'); } })).toMatch(/could not save/);
});

describe('what may be connected', () => {
  const home = '/Users/me';
  const base: PlaceContext = { home, platform: 'darwin', secrets: [home, '/Users/me/.ssh', '/Users/me/keys-of-app'], workRoots: ['/Users/me/wmux/bots', '/Users/me/Documents/wmux-bots'], connected: [{ path: '/Users/me/Projects', access: 'ask' }], repo: '/Users/me/app' };
  it.skipIf(process.platform === 'win32')('is a folder of the owner\'s, not a system\'s, a secret one, a bot\'s, or one that overlaps another', () => {
    for (const ok of ['/Users/me/Documents', '/Users/me/Downloads/x', '/Volumes/Disk', '/Users/me/Library/Mobile Documents/com~apple~CloudDocs', '/Users/me/Library/CloudStorage/OneDrive', '/Users/me/Projectsx']) expect(placeRefusal(ok, base), ok).toBeNull();
    for (const no of ['/', '/Users', '/Users/me', '/Volumes', '/System/Volumes/Data/Users/me/x', '/Users/me/Library', '/Users/me/Library/Mail', '/Users/me/.config', '/Users/me/a/.b', '/Users/me/keys-of-app/x', '/Users/me/wmux/bots/Desk', '/Users/me/Documents/wmux-bots', '/Users/me/app/docs', '/Users/me/Projects', '/Users/me/projects/a', '/Users/me/PROJECTS']) {
      if (process.platform === 'linux' && /projects|PROJECTS/.test(no)) continue;
      expect(placeRefusal(no, base), no).not.toBeNull();
    }
  });

  it.skipIf(process.platform === 'win32')('takes none of Linux\' own places, and what people keep beside them', () => {
    const linux = (p: string) => placeRefusal(p, { ...base, platform: 'linux' });
    for (const no of ['/etc', '/etc/ssh', '/usr/share', '/var', '/var/log', '/proc', '/sys', '/boot', '/root', '/run/user/1000', '/run/media', '/var/home', '/opt/app']) expect(linux(no), no).not.toBeNull();
    for (const yes of ['/srv/Inbox', '/data', '/run/media/me/Stick', '/mnt/disk/docs', '/var/home/me/Docs', '/etcetera']) expect(linux(yes), yes).toBeNull();
    expect(placeRefusal('/root/docs', { ...base, platform: 'linux', home: '/root' })).toBeNull();
  });

  it('knows Downloads, closed names, and the deepest place', () => {
    expect([isDownloads('/Users/me/Downloads/a', '/Users/me'), isDownloads('/Users/me/Documents', '/Users/me')]).toEqual([true, false]);
    expect([closedNameOf('a/b.md'), closedNameOf('a/.git/x'), closedNameOf('.x'), closedNameOf('Bitwarden_Export_1.json')].map((x) => x !== null)).toEqual([false, true, true, true]);
    const at = (p: string) => deepest(path.resolve(p), [{ root: path.resolve('/p/app'), n: 'repo' }, { root: path.resolve('/p'), n: 'folder' }, { root: path.resolve('/p/app'), n: 'tie' }, { root: path.resolve('/p/app/in'), n: 'inner' }])?.n ?? null;
    expect([at('/p/x'), at('/p/app/x'), at('/p/app/in/x'), at('/q')]).toEqual(['folder', 'repo', 'inner', null]);
    // A repository in the folder keeps its own names: no blanket rule for dots there.
    const rules = (shared: boolean) => connectedDenyRules('/p', { shared, out: ['/p/bots/Other'] }).join('\n');
    expect([rules(false).includes('/**/.*)'), rules(true).includes('/**/.*)'), rules(true).includes('Other')]).toEqual([true, false, true]);
  });
});

describe('the owner\'s handlers', () => {
  const sender = {} as never;
  let bot: BotProfile;
  it('answers once a change is on disk; a write that fails takes nothing back, and is said', async () => {
    vi.spyOn(await import('../../ipc/mainWindowSender'), 'isMainWindowSender').mockReturnValue(true);
    let wrote: (ok: boolean) => void = () => undefined;
    const gone = vi.fn();
    const h = make({ saved: () => new Promise<void>((done, no) => { wrote = (ok) => (ok ? done() : no(new Error('disk'))); }), disconnected: gone });
    const docs = path.join(dir, 'docs');
    bot = { ...bot, connected: [{ path: docs, access: 'ask' }] };
    let answered = false;
    const set = h.set(sender, { botId: BOT, path: docs, noSearch: true }).finally(() => { answered = true; });
    await Promise.resolve();
    expect([bot.connected?.[0].noSearch, answered]).toEqual([true, false]);
    wrote(true);
    expect(await set).not.toHaveProperty('unsaved');
    const off = h.disconnect(sender, { botId: BOT, path: docs });
    // Closed, and its suggestions gone, before the disk answers.
    await vi.waitFor(() => expect(gone).toHaveBeenCalledWith(BOT, docs), { timeout: 1_000 });
    wrote(false);
    expect(await off).toMatchObject({ ok: true, folders: [], unsaved: true });
    expect(bot.connected).toEqual([]);
  });

  const make = (over: object = {}) => connectedFolderHandlers(() => ({}) as never, {
    bot: (id) => (id === BOT ? bot : null),
    save: (_id, folders) => { bot = { ...bot, connected: [...folders] }; return true; },
    saved: async () => undefined,
    pick: async () => path.join(dir, 'docs'),
    // macOS' temp folder is a system place, so the rules of Linux here.
    places: () => ({ secrets: [], workRoots: [], platform: 'linux' }),
    probe: (async (q: { path: string }) => ({ ok: true, real: fs.realpathSync.native(q.path), dir: true, git: false, network: false })) as unknown as typeof probeFolder,
    home: dir,
    ...over,
  });
  beforeEach(async () => {
    bot = { id: BOT, engine: { kind: 'claude-sdk' } } as unknown as BotProfile;
    const guard = await import('../../ipc/mainWindowSender');
    vi.spyOn(guard, 'isMainWindowSender').mockImplementation((e) => e === sender);
  });

  it('connect the folder main asked for, set its switches, and let it go', async () => {
    const h = make();
    expect(await h.connect(sender, { botId: BOT })).toMatchObject({ ok: true, folders: [{ path: folder.path, outside: false }] });
    expect(bot.connected).toEqual([{ path: folder.path, access: 'ask' }]);
    expect(await h.connect(sender, { botId: BOT })).toMatchObject({ ok: false, error: expect.stringContaining('already') });
  });

  it('set one to read only, which is told, and to ask again; nothing else is taken', async () => {
    const readOnly = vi.fn();
    const h = make({ readOnly });
    await h.connect(sender, { botId: BOT });
    expect(await h.set(sender, { botId: BOT, path: folder.path, access: 'write' })).toMatchObject({ ok: false });
    expect(await h.set(sender, { botId: BOT, path: folder.path, noSearch: true })).toMatchObject({ ok: true, folders: [{ access: 'ask' }] });
    expect(readOnly).not.toHaveBeenCalled();
    expect(await h.set(sender, { botId: BOT, path: folder.path, access: 'read' })).toMatchObject({ ok: true, folders: [{ access: 'read', noSearch: true }] });
    expect(readOnly).toHaveBeenCalledWith(BOT);
    await h.set(sender, { botId: BOT, path: folder.path, access: 'ask' });
    expect(bot.connected).toEqual([{ path: folder.path, access: 'ask', noSearch: true }]);
    expect(readOnly).toHaveBeenCalledTimes(1);
  });

  it('keep what a form picked until its bot is made, then connect it as the bot is by then', async () => {
    let pick = path.join(dir, 'docs');
    fs.mkdirSync(path.join(dir, 'Downloads'));
    fs.mkdirSync(path.join(dir, 'app', 'in'), { recursive: true });
    const h = make({ pick: async () => pick });
    const tokens: string[] = [];
    const take = async (p: string) => { pick = p; const r = await h.pick(sender, { tokens }); if (r.ok && r.folder) tokens.push(r.folder.token); return r; };
    expect(await take(path.join(dir, 'docs'))).toMatchObject({ ok: true, folder: { path: folder.path, shown: path.join('~', 'docs') } });
    expect(await take(path.join(dir, 'docs'))).toMatchObject({ ok: false, error: expect.stringContaining('already') });
    expect(await take(dir)).toMatchObject({ ok: false });
    expect(await take(path.join(dir, 'Downloads'))).toMatchObject({ ok: true, folder: { note: 'downloads' } });
    expect(await take(path.join(dir, 'app', 'in'))).toMatchObject({ ok: true });
    expect(await h.pick({ other: true } as never, {})).toMatchObject({ ok: false });
    // The bot got a repository that holds the last one: that one is not connected, and it is said.
    bot = { ...bot, repo: { repoKey: 'github.com/a/b', repoPath: path.join(dir, 'app') } };
    expect(await h.attach(sender, { botId: BOT, tokens })).toMatchObject({ ok: false, error: expect.stringContaining(path.join('~', 'app', 'in')) });
    expect(bot.connected).toEqual([{ path: folder.path, access: 'ask' }, { path: path.join(dir, 'Downloads'), access: 'ask', outside: true }]);
    // A token is used once, and none is made up.
    expect(await h.attach(sender, { botId: BOT, tokens })).toEqual({ ok: false, error: '', lost: tokens });
    expect(await h.attach(sender, { botId: BOT, tokens: ['/etc'] })).toEqual({ ok: false, error: '', lost: ['/etc'] });
    expect(bot.connected).toHaveLength(2);
  });

  it('take a switch only for a folder that is connected, and nothing from another window', async () => {
    const gone = vi.fn();
    const h = make({ disconnected: gone });
    bot = { ...bot, connected: [folder] };
    expect(await h.set(sender, { botId: BOT, path: folder.path, outside: true })).toMatchObject({ ok: true, folders: [{ outside: true, noSearch: false }] });
    expect(await h.set(sender, { botId: BOT, path: folder.path, noSearch: true })).toMatchObject({ ok: true, folders: [{ outside: true, noSearch: true }] });
    expect(await h.set(sender, { botId: BOT, path: '/etc', outside: true })).toMatchObject({ ok: false });
    expect(await h.list({ other: true } as never, { botId: BOT })).toMatchObject({ ok: false });
    expect(await h.disconnect(sender, { botId: BOT, path: folder.path })).toMatchObject({ ok: true, folders: [] });
    expect(gone.mock.calls).toEqual([[BOT, folder.path]]);
  });

  it('refuse a network drive, one that cannot be told, one that does not answer, and a ninth folder', async () => {
    const as = (answer: object) => make({ probe: (async () => answer) as unknown as typeof probeFolder }).connect(sender, { botId: BOT });
    expect(await as({ ok: true, real: '/x', dir: true, git: false, network: true })).toMatchObject({ ok: false, error: expect.stringContaining('network') });
    expect(await as({ ok: true, real: '/x', dir: true, git: false, network: null })).toMatchObject({ ok: false });
    expect(await as({ ok: false, code: 'timeout' })).toMatchObject({ ok: false, error: expect.stringContaining('answer') });
    bot = { ...bot, connected: Array.from({ length: 8 }, (_, k) => ({ path: `/f${k}`, access: 'ask' as const })) };
    expect(await as({ ok: true, real: '/x', dir: true, git: false, network: false })).toMatchObject({ ok: false, error: expect.stringContaining('at most 8') });
  });
});

it('the look tells a local place from none', async () => {
  const at = await probeFolder({ op: 'place', path: dir });
  expect(at).toMatchObject({ ok: true, real: dir, dir: true, git: false, network: false });
  expect(await probeFolder({ op: 'place', path: path.join(dir, 'nope') })).toEqual({ ok: false, code: 'ENOENT' });
  put('docs/h.md', 'hash me');
  expect(await probeFolder({ op: 'look', root: folder.path, target: path.join(folder.path, 'h.md'), sizes: [7] })).toMatchObject({ ok: true, file: true, size: 7, hash: contentHash('hash me') });
});
