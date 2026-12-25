import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SAVED_FROM_MAX, SavedFrom } from '../savedFrom';

const BOT = 'bot-0000000a';
let dir = '';
const file = (): string => path.join(dir, 'factory', 'saved-from.json');
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-savedfrom-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); vi.restoreAllMocks(); });

describe('SavedFrom', () => {
  it('knows the folders of a text after a restart, for its bot only, and writes nothing for a clean one', () => {
    const s = new SavedFrom(dir);
    expect(s.saving(BOT, 'tea at four', null)).toBe(true);
    expect(fs.existsSync(file())).toBe(false);
    expect(s.saving(BOT, 'Acme owes 82,000', ['/docs/Bills'])).toBe(true);
    const later = new SavedFrom(dir);
    expect(later.of(BOT, ['tea at four'])).toBeNull();
    expect(later.of(BOT, ['tea at four', ' Acme owes 82,000\n'])).toEqual(['/docs/Bills']);
    expect(later.of('bot-0000000b', ['Acme owes 82,000'])).toBeNull();
    // Put in order as it was stored.
    expect(later.of(BOT, ['Acme  owes\r\n82,000'])).toEqual(['/docs/Bills']);
    // Its text is not in the record.
    expect(fs.readFileSync(file(), 'utf8')).not.toContain('Acme');
  });

  it('a press for several texts is one, and taking it back brings all of it back, also what it had ended', () => {
    const s = new SavedFrom(dir);
    s.saving(BOT, 'title', ['/docs/Bills']);
    s.saving(BOT, 'prompt', ['/docs/Letters']);
    s.saving(BOT, 'a later note', ['/docs/Bills'], [], ['title']);
    const id = s.notPrivate(BOT, ['title', 'prompt', 'of no folder']);
    expect(s.of(BOT, ['title', 'prompt', 'a later note'])).toBeNull();
    expect(s.undo('bot-0000000b', id ?? '')).toBe(false);
    expect(s.undo(BOT, id ?? '')).toBe(true);
    expect(new SavedFrom(dir).of(BOT, ['title', 'prompt'])).toEqual(['/docs/Bills', '/docs/Letters']);
    expect(s.of(BOT, ['a later note'])).toEqual(['/docs/Bills']);
    expect(s.undo(BOT, id ?? '')).toBe(false);
  });

  it('"Not private" ends it for exactly this text; one joined from it takes the folders, not the word', () => {
    const s = new SavedFrom(dir);
    s.saving(BOT, 'bills are in Bills', ['/docs/Bills']);
    s.saving(BOT, 'letters are in Letters', ['/docs/Letters']);
    expect(s.notPrivate(BOT, ['bills are in Bills'])).not.toBeNull();
    expect(new SavedFrom(dir).of(BOT, ['bills are in Bills'])).toBeNull();
    // Saved again as it is: the owner's word stands.
    expect(s.saving(BOT, 'bills are in Bills', ['/docs/Bills'])).toBe(true);
    expect(s.of(BOT, ['bills are in Bills'])).toBeNull();
    // Joined by the tidy-up: the folders of both, whatever was said of one.
    expect(s.saving(BOT, 'bills and letters', null, ['bills are in Bills', 'letters are in Letters'])).toBe(true);
    expect(s.of(BOT, ['bills and letters'])).toEqual(['/docs/Bills', '/docs/Letters']);
    // Changed, also in a conversation that read nothing: another text, private again.
    s.saving(BOT, 'bills are in Bills, 3 open', null, ['bills are in Bills']);
    expect(s.of(BOT, ['bills are in Bills, 3 open'])).toEqual(['/docs/Bills']);
  });

  it('what is saved while the bot only remembers a folder ends with the text it remembered; what it read itself does not', () => {
    const s = new SavedFrom(dir);
    s.saving(BOT, 'bills are in Bills', ['/docs/Bills']);
    s.saving(BOT, 'letters are in Letters', ['/docs/Letters']);
    s.saving(BOT, 'tea at four', ['/docs/Bills'], [], ['bills are in Bills']);
    s.saving(BOT, 'cake at five', ['/docs/Bills'], [], ['tea at four']);
    s.saving(BOT, 'both', ['/docs/Bills', '/docs/Letters'], [], ['bills are in Bills', 'letters are in Letters']);
    s.saving(BOT, 'Acme owes 82,000', ['/docs/Bills']);
    // Read itself since: the text stands on its own.
    s.saving(BOT, 'seen again', ['/docs/Bills'], [], ['bills are in Bills']);
    s.saving(BOT, 'seen again', ['/docs/Bills']);
    const later = new SavedFrom(dir);
    expect(later.of(BOT, ['tea at four'])).toEqual(['/docs/Bills']);
    expect(later.notPrivate(BOT, ['bills are in Bills'])).not.toBeNull();
    const after = new SavedFrom(dir);
    expect(['tea at four', 'cake at five'].map((t) => after.of(BOT, [t]))).toEqual([null, null]);
    expect(['both', 'Acme owes 82,000', 'seen again'].map((t) => after.of(BOT, [t]) !== null)).toEqual([true, true, true]);
    after.notPrivate(BOT, ['letters are in Letters']);
    expect(after.of(BOT, ['both'])).toBeNull();
  });

  it('a record that cannot be read: any text may come from a folder, nothing that needs an entry is saved, the file stays', () => {
    fs.mkdirSync(path.dirname(file()), { recursive: true });
    fs.writeFileSync(file(), '{"version":9}');
    const s = new SavedFrom(dir);
    expect(s.of(BOT, ['x'])).toEqual([]);
    expect(s.of(BOT, [])).toBeNull();
    expect(s.saving(BOT, 'x', ['/docs'])).toBe(false);
    expect(s.saving(BOT, 'x', null)).toBe(true);
    expect(s.notPrivate(BOT, ['x'])).toBeNull();
    expect(fs.readFileSync(file(), 'utf8')).toBe('{"version":9}');
  });

  it('drops the oldest entries past the limit and those of bots that are gone', () => {
    fs.mkdirSync(path.dirname(file()), { recursive: true });
    fs.writeFileSync(file(), JSON.stringify({ version: 1, bots: { [BOT]: Array.from({ length: SAVED_FROM_MAX }, (_, i) => [i.toString(16).padStart(64, '0'), ['/docs']]) } }));
    const s = new SavedFrom(dir);
    expect(s.saving(BOT, 'new', ['/docs'])).toBe(true);
    const kept = (JSON.parse(fs.readFileSync(file(), 'utf8')) as { bots: Record<string, unknown[][]> }).bots[BOT];
    expect(kept).toHaveLength(SAVED_FROM_MAX);
    expect(kept[0][0]).toBe('1'.padStart(64, '0'));
    expect(s.of(BOT, ['new'])).toEqual(['/docs']);
    s.keepOnly(() => false);
    expect(new SavedFrom(dir).of(BOT, ['new'])).toBeNull();
  });
});
