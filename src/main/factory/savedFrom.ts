// ─── Which connected folders a bot's saved texts come from ─────────────────
//
// A conversation that read a folder the owner connected can save text that
// comes back in a later one: a note, a work item's words, a routine's prompt,
// the bot's job. Main records beside them, by the hash of the text, the folders that conversation had read; whoever is given the text
// again has read in those folders too (conversationMarks.ts noteFoldersShown).
// One entry per text and bot, wherever the text is kept.
//
// The owner can say that a text is not private: its entry stays, and brings
// nothing any more. A changed text is another one. Text the owner approved on
// a card, whole, has no entry (a skill, the owner's profile).
//
// A conversation that only remembers something of a folder saves more text: it
// may hold the same thing, so it has an entry too, which names the texts it
// remembered (`via`). The owner's word on those ends it as well: one press, not
// one for every note since.
//
// The entry is written before the text, so a text is never there without it.
// All in `<wmuxDir>/factory/saved-from.json`. One that cannot be read means:
// every text may come from a folder, which one is not known; nothing is
// written over it, and nothing that needs an entry is saved.

import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getWmuxDir } from '../../daemon/config';
import { atomicWriteJSONSync } from '../../daemon/util/atomicWrite/core';
import { BOT_ID_RE } from '../../shared/bot';
import { sanitizeConversationFolders } from '../../shared/room';
import { conversationRemembers, foldersOfWords } from './conversationMarks';

const VERSION = 1;
/** Per bot. Its notes, items, routines and job hold a few hundred texts at
 *  most, so the oldest entries past this are of texts long gone. */
export const SAVED_FROM_MAX = 5000;
/** Presses of "Not private" that can be taken back. */
const PRESSES_MAX = 50;

interface Entry { folders: string[]; notPrivate?: true; via?: string[] }
type Data = Map<string, Map<string, Entry>>;

const HASH_RE = /^[0-9a-f]{64}$/;
/** A store may put a text's line ends and spaces in order as it saves it. */
const hashOf = (text: string): string => createHash('sha256').update(text.replace(/\s+/g, ' ').trim()).digest('hex');

function parse(raw: unknown): Data | null {
  const d = raw as { version?: unknown; bots?: unknown } | null;
  if (!d || typeof d !== 'object' || d.version !== VERSION || !d.bots || typeof d.bots !== 'object') return null;
  const out: Data = new Map();
  for (const [botId, list] of Object.entries(d.bots)) {
    if (!BOT_ID_RE.test(botId) || !Array.isArray(list)) return null;
    const of = new Map<string, Entry>();
    for (const e of list as unknown[]) {
      const [hash, folders, more] = Array.isArray(e) ? e as unknown[] : [];
      const { notPrivate: open, via } = (more ?? {}) as { notPrivate?: unknown; via?: unknown };
      const names = sanitizeConversationFolders(folders);
      if (typeof hash !== 'string' || !HASH_RE.test(hash) || !names || (open !== undefined && open !== true)
        || (via !== undefined && !(Array.isArray(via) && via.length > 0 && via.every((h) => typeof h === 'string' && HASH_RE.test(h))))) return null;
      of.set(hash, { folders: names, ...(open ? { notPrivate: true as const } : {}), ...(via ? { via: via as string[] } : {}) });
    }
    out.set(botId, of);
  }
  return out;
}

export class SavedFrom {
  /** null: not read yet, or not readable (asked again at the next call). */
  private data: Data | null = null;
  private readonly presses = new Map<string, { botId: string; before: Array<[string, Entry]> }>();

  constructor(private readonly wmuxDir: string) {}

  private file(): string {
    return path.join(this.wmuxDir, 'factory', 'saved-from.json');
  }

  private load(): Data | null {
    if (this.data) return this.data;
    try {
      this.data = parse(JSON.parse(fs.readFileSync(this.file(), 'utf8')));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') this.data = new Map();
    }
    return this.data;
  }

  private save(botId: string, of: Map<string, Entry>): boolean {
    const next: Data = new Map(this.load() ?? []);
    for (const key of of.keys()) {
      if (of.size <= SAVED_FROM_MAX) break;
      of.delete(key);
    }
    if (of.size > 0) next.set(botId, of);
    else next.delete(botId);
    try {
      fs.mkdirSync(path.dirname(this.file()), { recursive: true, mode: 0o700 });
      atomicWriteJSONSync(this.file(), {
        version: VERSION,
        bots: Object.fromEntries([...next].map(([id, m]) => [id, [...m].map(([h, e]) => [h, e.folders, ...(e.notPrivate || e.via ? [{ ...(e.notPrivate ? { notPrivate: true } : {}), ...(e.via ? { via: e.via } : {}) }] : [])])])),
      }, { durable: true });
      this.data = next;
      return true;
    } catch (err) {
      console.warn('[factory] saved texts: where they come from could not be saved', err instanceof Error ? err.message : '');
      return false;
    }
  }

  /** `text` is about to be saved. `folders`: those of the conversation that
   *  saves it, null when it read in none; `made`: the saved texts it is made
   *  of, whose folders it takes over, also of one the owner said is not
   *  private: that was about that text only; `via`: that conversation has read
   *  in no folder itself, and these saved texts are what it remembers.
   *  False: it may not be saved. */
  saving(botId: string, text: string, folders: readonly string[] | null, made: readonly string[] = [], via: readonly string[] = []): boolean {
    const before = this.from(botId, made, true);
    if (!folders && !before) return true;
    const d = this.load();
    if (!d || !BOT_ID_RE.test(botId)) return false;
    const of = new Map(d.get(botId) ?? []);
    const key = hashOf(text);
    const had = of.get(key);
    const all = sanitizeConversationFolders([...(had?.folders ?? []), ...(folders ?? []), ...(before ?? [])]) ?? [];
    const through = before || via.length === 0 || (had && !had.via) ? [] : [...new Set([...(had?.via ?? []), ...via.map(hashOf).filter((h) => h !== key && d.get(botId)?.get(h) && !d.get(botId)?.get(h)?.notPrivate)])];
    // The owner's word on exactly this text stands.
    if (had && (had.notPrivate || (all.length === had.folders.length && through.length === (had.via?.length ?? 0)))) return true;
    of.delete(key);
    of.set(key, { folders: all, ...(through.length > 0 ? { via: through } : {}) });
    return this.save(botId, of);
  }

  /** The folders these texts come from, as far as they are known; null: none
   *  of them comes from one. */
  of(botId: string, texts: readonly string[]): string[] | null {
    return this.from(botId, texts, false);
  }

  private from(botId: string, texts: readonly string[], all: boolean): string[] | null {
    if (texts.length === 0) return null;
    const d = this.load();
    if (!d) return [];
    const mine = d.get(botId);
    const from = texts.map((t) => mine?.get(hashOf(t))).filter((e): e is Entry => !!e && (all || !e.notPrivate));
    return from.length > 0 ? [...new Set(from.flatMap((e) => e.folders))] : null;
  }

  /** The owner says `texts` are not private. The id takes it back (undo);
   *  null: it could not be saved. */
  notPrivate(botId: string, texts: readonly string[]): string | null {
    const d = this.load();
    if (!d) return null;
    const mine = d.get(botId) ?? new Map<string, Entry>();
    const of = new Map(mine);
    const ended = texts.map(hashOf).filter((h) => of.has(h) && !of.get(h)?.notPrivate);
    for (let key = ended.pop(); key !== undefined; key = ended.pop()) {
      of.set(key, { folders: of.get(key)?.folders ?? [], notPrivate: true });
      // What was saved while the bot remembered nothing but ended ones goes too.
      for (const [h, e] of of) {
        if (e.notPrivate || !e.via?.includes(key)) continue;
        const via = e.via.filter((x) => x !== key);
        of.set(h, { folders: e.folders, ...(via.length > 0 ? { via } : {}) });
        if (via.length === 0) ended.push(h);
      }
    }
    const before = [...mine].filter(([h, e]) => of.get(h) !== e);
    if (before.length > 0 && !this.save(botId, of)) return null;
    const id = randomUUID();
    this.presses.set(id, { botId, before });
    for (const old of this.presses.keys()) {
      if (this.presses.size <= PRESSES_MAX) break;
      this.presses.delete(old);
    }
    return id;
  }

  /** Take that word back, while this app runs. */
  undo(botId: string, id: string): boolean {
    const press = this.presses.get(id);
    const d = this.load();
    if (!d || press?.botId !== botId) return false;
    if (press.before.length > 0 && !this.save(botId, new Map([...(d.get(botId) ?? []), ...press.before]))) return false;
    this.presses.delete(id);
    return true;
  }

  /** The bots that are gone take their entries along. */
  keepOnly(has: (botId: string) => boolean): void {
    for (const botId of [...(this.load()?.keys() ?? [])]) if (!has(botId)) this.save(botId, new Map());
  }
}

const stores = new Map<string, SavedFrom>();
export function getSavedFrom(wmuxDir: string = getWmuxDir()): SavedFrom {
  const had = stores.get(wmuxDir) ?? new SavedFrom(wmuxDir);
  stores.set(wmuxDir, had);
  return had;
}

/** A bot's conversation saves `text`, made of the saved texts `made`: its
 *  entry. False: it may not be saved. */
export function savingFromConversation(botId: string, text: string, made: readonly string[] = [], wmuxDir?: string): boolean {
  const s = getSavedFrom(wmuxDir);
  return s.saving(botId, text, foldersOfWords(botId), made, conversationRemembers(botId) ? rememberedTexts(botId) : []);
}

let texts: ((botId: string) => readonly string[]) | null = null;
/** Every text of a bot that a session of it starts with or can be given. */
export function setRememberedTexts(fn: ((botId: string) => readonly string[]) | null): void {
  texts = fn;
}
function rememberedTexts(botId: string): readonly string[] {
  try {
    return texts?.(botId) ?? [];
  } catch {
    return [];
  }
}
