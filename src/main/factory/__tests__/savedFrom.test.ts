import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __resetConversationMarksForTesting, cardMarksOf, conversationFolders, conversationNoted, conversationRemembers, foldersOfOrigins, foldersOfWords, noteFoldersShown, noteWordsShown, originsToSave, readNoSearch, setSavedTextFolders, startConversation } from '../conversationMarks';
import { BotStore, botsFilePath, setBotStore } from '../botStore';
import { NO_SEARCH_ORIGIN, sanitizeConversationFolders } from '../../../shared/room';
import { SAVED_FROM_MAX, SavedFrom, setKeptTexts } from '../savedFrom';

const BOT = 'bot-0000000a';
let dir = '';
const file = (): string => path.join(dir, 'factory', 'saved-from.json');
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-savedfrom-')); });
afterEach(() => { setSavedTextFolders(null); fs.rmSync(dir, { recursive: true, force: true }); vi.restoreAllMocks(); });

/** The folders behind where they come from. */
const folders = (s: SavedFrom, ...texts: string[]): string[] => {
  setSavedTextFolders((o) => s.foldersOf(o));
  return foldersOfOrigins(s.of(BOT, texts) ?? ['none']);
};

describe('SavedFrom', () => {
  it('knows the folders of a text after a restart, for its bot only, and writes nothing for a clean one', () => {
    const s = new SavedFrom(dir);
    expect(s.saving(BOT, 'tea at four', null)).toBe(true);
    expect(fs.existsSync(file())).toBe(false);
    expect(s.saving(BOT, 'Acme owes 82,000', ['/docs/Bills'])).toBe(true);
    const later = new SavedFrom(dir);
    expect(later.folders(BOT, ['tea at four'])).toBeNull();
    expect(folders(later, ...['tea at four', ' Acme owes 82,000\n'])).toEqual(['/docs/Bills']);
    expect(later.folders('bot-0000000b', ['Acme owes 82,000'])).toBeNull();
    // Put in order as it was stored.
    expect(folders(later, ...['Acme  owes\r\n82,000'])).toEqual(['/docs/Bills']);
    // Its text is not in the record.
    expect(fs.readFileSync(file(), 'utf8')).not.toContain('Acme');
  });

  it('one of a text saved while the bot only remembered another follows what the owner says of that one, and Undo brings all of it back', () => {
    const s = new SavedFrom(dir);
    s.saving(BOT, 'bills are in Bills', ['/docs/Bills']);
    s.saving(BOT, 'letters are in Letters', ['/docs/Letters']);
    const bills = s.of(BOT, ['bills are in Bills']);
    const letters = s.of(BOT, ['letters are in Letters']);
    expect(bills).toEqual([expect.stringMatching(/^saved:bot-0000000a:[0-9a-f]{64}$/)]);
    expect(folders(s, 'bills are in Bills')).toEqual(['/docs/Bills']);
    s.saving(BOT, 'tea at four', bills);
    // What remembers that one names the first, not one another.
    s.saving(BOT, 'cake at five', s.of(BOT, ['tea at four']));
    s.saving(BOT, 'tea at four', s.of(BOT, ['cake at five']));
    expect(s.of(BOT, ['cake at five', 'tea at four'])).toEqual(bills);
    s.saving(BOT, 'both', [...(bills ?? []), ...(letters ?? [])]);
    // Saved again as it is, as for a routine whose hour changes; and changed.
    s.saving(BOT, 'tea at four', bills, ['tea at four']);
    s.saving(BOT, 'tea at six', bills, ['tea at four']);
    // Read itself since: it stands on its own.
    s.saving(BOT, 'seen again', bills);
    s.saving(BOT, 'seen again', ['/docs/Bills']);
    const follow = ['tea at four', 'cake at five', 'tea at six'];
    expect(s.setPrivate(BOT, ['bills are in Bills'], false)).toBe(true);
    const after = new SavedFrom(dir);
    expect(follow.map((t) => after.folders(BOT, [t]))).toEqual([null, null, null]);
    expect(folders(after, 'both')).toEqual(['/docs/Letters']);
    expect(folders(after, 'seen again')).toEqual(['/docs/Bills']);
    // Saved now, by a conversation given what is not private any more: not private either.
    setSavedTextFolders((o) => after.foldersOf(o));
    startConversation(BOT, { tainted: false, signedIn: false }, { fresh: true });
    noteFoldersShown(BOT, after.of(BOT, ['bills are in Bills']) ?? []);
    expect([conversationNoted(BOT, 'connectedRead'), conversationFolders(BOT)]).toEqual([false, []]);
    const card = cardMarksOf(BOT);
    after.saving(BOT, 'juice at one', foldersOfWords(BOT));
    expect(after.folders(BOT, ['juice at one'])).toBeNull();
    // A folder it comes from since the press is not lost with the Undo.
    after.saving(BOT, 'cake at five', ['/docs/Taxes']);
    expect(after.setPrivate(BOT, ['bills are in Bills'], true)).toBe(true);
    expect(follow.map((t) => folders(after, t))).toEqual([['/docs/Bills'], ['/docs/Taxes', '/docs/Bills'], ['/docs/Bills']]);
    expect(folders(after, 'juice at one')).toEqual(['/docs/Bills']);
    // What it posted meanwhile as well.
    startConversation(BOT, { tainted: false, signedIn: false }, { fresh: true });
    noteWordsShown(BOT, card);
    expect(conversationFolders(BOT)).toEqual(['/docs/Bills']);
    __resetConversationMarksForTesting();
  });

  it('the owner\'s word on a note reaches what was posted from it: a card read in the next conversation brings the folder no more', () => {
    const s = new SavedFrom(dir);
    setSavedTextFolders((o) => s.foldersOf(o));
    try {
      s.saving(BOT, 'bills are in Bills', ['/docs/Bills']);
      startConversation(BOT, { tainted: false, signedIn: false }, { fresh: true });
      noteFoldersShown(BOT, s.of(BOT, ['bills are in Bills']) ?? []);
      expect([conversationFolders(BOT), conversationRemembers(BOT)]).toEqual([['/docs/Bills'], true]);
      const card = cardMarksOf(BOT);
      const next = () => {
        startConversation(BOT, { tainted: false, signedIn: false }, { fresh: true });
        noteWordsShown(BOT, card);
        return [conversationFolders(BOT), conversationRemembers(BOT), conversationNoted(BOT, 'connectedRead')];
      };
      expect(next()).toEqual([['/docs/Bills'], true, true]);
      s.setPrivate(BOT, ['bills are in Bills'], false);
      expect(next()).toEqual([[], false, false]);
      // Read in the folder itself as well: that stays.
      noteFoldersShown(BOT, ['/docs/Bills']);
      expect([conversationFolders(BOT), conversationRemembers(BOT)]).toEqual([['/docs/Bills'], false]);
    } finally {
      __resetConversationMarksForTesting();
    }
  });

  it('what a conversation has besides that text stays: a folder it read, another private text, and one whose record is gone', () => {
    const s = new SavedFrom(dir);
    setSavedTextFolders((o) => s.foldersOf(o));
    try {
      s.saving(BOT, 'note', ['/docs/Bills']);
      s.saving(BOT, 'other', ['/docs/Letters']);
      const [note, other] = ['note', 'other'].map((t) => s.of(BOT, [t]) ?? []);
      const gone = `saved:${BOT}:${'f'.repeat(64)}`;
      const with_ = (more: string[]) => {
        startConversation(BOT, { tainted: false, signedIn: false }, { fresh: true });
        noteFoldersShown(BOT, [...note, ...more]);
        // What it writes then names all of it.
        const text = `summary with ${more.join()}`;
        s.saving(BOT, text, foldersOfWords(BOT));
        s.setPrivate(BOT, ['note'], false);
        const left = [conversationFolders(BOT), folders(s, text)];
        s.setPrivate(BOT, ['note'], true);
        return left;
      };
      expect(with_(['/docs/Bills'])).toEqual([['/docs/Bills'], ['/docs/Bills']]);
      expect(with_(other)).toEqual([['/docs/Letters'], ['/docs/Letters']]);
      expect(with_([gone])).toEqual([['?'], ['?']]);
      expect(with_([])[0]).toEqual([]);
      expect(conversationRemembers(BOT)).toBe(true);
      // The record cannot be read: every saved text counts, and which folder is not known.
      fs.writeFileSync(file(), '{"version":9}');
      const broken = new SavedFrom(dir);
      setSavedTextFolders((o) => broken.foldersOf(o));
      expect([conversationFolders(BOT), broken.of(BOT, ['note'])]).toEqual([['?'], ['?']]);
    } finally {
      __resetConversationMarksForTesting();
    }
  });

  it('what comes from a folder kept out of web searches keeps that too, until the owner says the text is not private', () => {
    const s = new SavedFrom(dir);
    setSavedTextFolders((o) => s.foldersOf(o));
    const given = (texts: string[]) => {
      startConversation(BOT, { tainted: false, signedIn: false }, { fresh: true });
      noteFoldersShown(BOT, s.of(BOT, texts) ?? []);
      return [conversationNoted(BOT, 'noSearch'), readNoSearch(BOT), conversationFolders(BOT)];
    };
    try {
      startConversation(BOT, { tainted: false, signedIn: false }, { fresh: true });
      noteFoldersShown(BOT, ['/docs/Letters']);
      s.saving(BOT, 'open', originsToSave(BOT));
      noteFoldersShown(BOT, [NO_SEARCH_ORIGIN, '/docs/Bills']);
      s.saving(BOT, 'kept', originsToSave(BOT));
      expect(given(['open'])).toEqual([false, false, ['/docs/Letters']]);
      expect(given(['kept'])).toEqual([true, false, ['/docs/Letters', '/docs/Bills']]);
      // The line under it names the folders alone.
      expect(s.folders(BOT, ['kept'])).toEqual(['/docs/Letters', '/docs/Bills']);
      // What is saved while it is only remembered follows it, and so does this conversation.
      s.saving(BOT, 'later', originsToSave(BOT));
      s.setPrivate(BOT, ['kept'], false);
      expect(conversationNoted(BOT, 'noSearch')).toBe(false);
      expect(given(['later'])).toEqual([false, false, []]);
      s.setPrivate(BOT, ['kept'], true);
      expect(conversationNoted(BOT, 'noSearch')).toBe(true);
      expect(new SavedFrom(dir).folders(BOT, ['later'])).toEqual(['/docs/Letters', '/docs/Bills']);
      // One that read the folder itself has it whatever is said of the text.
      given(['kept']);
      noteFoldersShown(BOT, [NO_SEARCH_ORIGIN, '/docs/Bills']);
      s.setPrivate(BOT, ['kept'], false);
      expect(conversationNoted(BOT, 'noSearch')).toBe(true);
      // More than a list holds: it is not what is dropped.
      expect(sanitizeConversationFolders([...Array.from({ length: 30 }, (_, i) => `/docs/${i}`), NO_SEARCH_ORIGIN])).toContain(NO_SEARCH_ORIGIN);
    } finally {
      __resetConversationMarksForTesting();
    }
  });

  it('"Not private" ends it for exactly this text; one joined from it takes the folders, not the word', () => {
    const s = new SavedFrom(dir);
    s.saving(BOT, 'bills are in Bills', ['/docs/Bills']);
    s.saving(BOT, 'letters are in Letters', ['/docs/Letters']);
    expect(s.setPrivate(BOT, ['bills are in Bills'], false)).toBe(true);
    expect(new SavedFrom(dir).folders(BOT, ['bills are in Bills'])).toBeNull();
    // Saved again as it is: the owner's word stands.
    expect(s.saving(BOT, 'bills are in Bills', ['/docs/Bills'])).toBe(true);
    expect(s.folders(BOT, ['bills are in Bills'])).toBeNull();
    // Joined by the tidy-up: the folders of both, whatever was said of one.
    expect(s.saving(BOT, 'bills and letters', null, ['bills are in Bills', 'letters are in Letters'])).toBe(true);
    expect(folders(s, ...['bills and letters'])).toEqual(['/docs/Bills', '/docs/Letters']);
    // Changed, also in a conversation that read nothing: another text, private again.
    s.saving(BOT, 'bills are in Bills, 3 open', null, ['bills are in Bills']);
    expect(folders(s, ...['bills are in Bills, 3 open'])).toEqual(['/docs/Bills']);
  });

  it('more texts than a record names: those that are not private go first, and a conversation never gets a folder nobody can name', () => {
    const s = new SavedFrom(dir);
    setSavedTextFolders((o) => s.foldersOf(o));
    try {
      const notes = Array.from({ length: 25 }, (_, i) => `note ${i}`);
      for (const n of notes) s.saving(BOT, n, ['/docs/Bills']);
      s.setPrivate(BOT, notes, false);
      const given = () => {
        startConversation(BOT, { tainted: false, signedIn: false }, { fresh: true });
        noteFoldersShown(BOT, s.of(BOT, notes) ?? []);
        return conversationFolders(BOT);
      };
      expect(given()).toEqual([]);
      expect(conversationNoted(BOT, 'connectedRead')).toBe(false);
      // What it saves then is as open.
      s.saving(BOT, 'sum', originsToSave(BOT));
      expect(s.folders(BOT, ['sum'])).toBeNull();
      // One among them is private again, and is the one that is kept.
      s.setPrivate(BOT, ['note 3'], true);
      expect(given()).toEqual(['/docs/Bills']);
      expect(conversationRemembers(BOT)).toBe(true);
      // Too many private ones: their folders stand for them.
      s.setPrivate(BOT, notes, true);
      expect(given()).toEqual(['/docs/Bills']);
      expect(conversationRemembers(BOT)).toBe(false);
    } finally {
      __resetConversationMarksForTesting();
    }
  });

  it('reads the file as it was before a write that a crash cut off', () => {
    new SavedFrom(dir).saving(BOT, 'Acme owes 82,000', ['/docs/Bills']);
    fs.renameSync(file(), `${file()}.bak`);
    const s = new SavedFrom(dir);
    expect(folders(s, 'Acme owes 82,000')).toEqual(['/docs/Bills']);
    // And the next write keeps it.
    s.saving(BOT, 'more', ['/docs/Bills']);
    expect(folders(new SavedFrom(dir), 'Acme owes 82,000')).toEqual(['/docs/Bills']);
    fs.renameSync(file(), `${file()}.bak`);
    fs.writeFileSync(`${file()}.bak`, 'x');
    expect(new SavedFrom(dir).of(BOT, ['tea'])).toEqual(['?']);
  });

  it('a record that cannot be read: any text may come from a folder, nothing that needs an entry is saved, the file stays', () => {
    fs.mkdirSync(path.dirname(file()), { recursive: true });
    fs.writeFileSync(file(), '{"version":9}');
    const s = new SavedFrom(dir);
    expect(s.of(BOT, ['x'])).toEqual(['?']);
    expect(s.folders(BOT, [])).toBeNull();
    expect(s.saving(BOT, 'x', ['/docs'])).toBe(false);
    expect(s.saving(BOT, 'x', null)).toBe(true);
    expect(s.setPrivate(BOT, ['x'], false)).toBe(false);
    expect(fs.readFileSync(file(), 'utf8')).toBe('{"version":9}');
  });

  it('when the record cannot say, searches stop only for a bot with a folder that is, or was, kept out of them', async () => {
    fs.mkdirSync(path.dirname(file()), { recursive: true });
    fs.writeFileSync(file(), '{"version":9}');
    const s = new SavedFrom(dir);
    setSavedTextFolders((o) => s.foldersOf(o));
    const bots = () => { const b = new BotStore(botsFilePath(dir)); b.load(); return b; };
    const store = bots();
    setBotStore(store);
    const made = store.create({ workspaceId: 'ws-1', name: 'Desk' });
    if (!made.ok) throw new Error('create');
    const id = made.bot.id;
    const searches = (origins: string[] | null) => {
      startConversation(id, { tainted: false, signedIn: false }, { fresh: true });
      noteFoldersShown(id, origins ?? []);
      return [conversationFolders(id), !conversationNoted(id, 'noSearch')];
    };
    const gone = [`saved:${id}:${'f'.repeat(64)}`];
    try {
      store.setConnected(id, [{ path: '/docs/Bills', access: 'read' }]);
      expect([searches(s.of(id, ['x'])), searches(gone)]).toEqual([[['?'], true], [['?'], true]]);
      store.setConnected(id, [{ path: '/docs/Bills', access: 'read', noSearch: true }]);
      expect([searches(s.of(id, ['x'])), searches(gone)]).toEqual([[['?'], false], [['?'], false]]);
      // Disconnected since, and after a restart.
      store.setConnected(id, []);
      await store.flush();
      setBotStore(bots());
      expect([searches(s.of(id, ['x'])), searches(gone)]).toEqual([[['?'], false], [['?'], false]]);
    } finally {
      setBotStore(null);
      __resetConversationMarksForTesting();
    }
  });

  it('drops the oldest entries past the limit, never one whose text is kept or which another names, and those of bots that are gone', () => {
    const first = new SavedFrom(dir);
    first.saving(BOT, 'the job', ['/docs']);
    first.saving(BOT, 'gone, but named', ['/docs']);
    first.saving(BOT, 'follows', first.of(BOT, ['gone, but named']));
    const kept = (JSON.parse(fs.readFileSync(file(), 'utf8')) as { bots: Record<string, unknown[]> }).bots[BOT];
    fs.writeFileSync(file(), JSON.stringify({ version: 1, bots: { [BOT]: [...kept, ...Array.from({ length: SAVED_FROM_MAX - 3 }, (_, i) => [i.toString(16).padStart(64, '0'), ['/docs']])] } }));
    const count = () => (JSON.parse(fs.readFileSync(file(), 'utf8')) as { bots: Record<string, unknown[]> }).bots[BOT].length;
    // What is kept is not known: nothing goes.
    const s = new SavedFrom(dir);
    expect(s.saving(BOT, 'new', ['/docs'])).toBe(true);
    expect(count()).toBe(SAVED_FROM_MAX + 1);
    setKeptTexts(() => ['the job', 'follows']);
    try {
      expect(s.saving(BOT, 'newer', ['/docs'])).toBe(true);
    } finally {
      setKeptTexts(null);
    }
    expect(count()).toBe(SAVED_FROM_MAX);
    for (const t of ['the job', 'gone, but named', 'follows', 'new', 'newer']) expect(folders(s, t), t).toEqual(['/docs']);
    s.keepOnly(() => false);
    expect(new SavedFrom(dir).folders(BOT, ['new'])).toBeNull();
  });
});
