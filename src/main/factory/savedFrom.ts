// ─── Which connected folders a bot's saved texts come from ─────────────────
//
// A conversation that read a folder the owner connected can save text that
// comes back in a later one: a note, a work item's words, a routine's prompt,
// the bot's job. Main records beside them, by the hash of the text, where that
// conversation's words came from; whoever is given the text again has it from
// there too (conversationMarks.ts noteFoldersShown). One entry per text and
// bot, wherever the text is kept.
//
// The owner can say that a text is not private: its entry stays, and brings
// nothing any more. A changed text is another one. Text the owner approved on
// a card, whole, has no entry (a skill, the owner's profile).
//
// Whoever is given a saved text notes the text, not the folder
// (shared/room.ts savedTextOrigin). So what a bot saves, posts or starts while
// it only remembers that text names it as well, and all of it follows what the
// owner says of the one: one press, not one for every note since, and Undo
// brings all of it back. An entry names only texts of a conversation that had
// read the folder itself, so none leads round to itself.
//
// The entry is written before the text, so a text is never there without it.
// All in `<wmuxDir>/factory/saved-from.json`. One that cannot be read means:
// every text may come from a folder, which one is not known; nothing is
// written over it, and nothing that needs an entry is saved.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getWmuxDir } from '../../daemon/config';
import { atomicWriteJSONSync } from '../../daemon/util/atomicWrite/core';
import { readOrBak } from './readOrBak';
import { BOT_ID_RE } from '../../shared/bot';
import { NO_SEARCH_ORIGIN, UNKNOWN_FOLDER, parseSavedTextOrigin, sanitizeConversationFolders, savedTextOrigin } from '../../shared/room';
import { getBotStore } from './botStore';
import { fitOrigins, originsToSave } from './conversationMarks';

/** Where a bot's saved words come from when the record cannot say: from a
 *  folder that is not known, and from one kept out of web searches when the
 *  owner ever kept one of this bot's so. */
export function unknownOrigins(botId: string): string[] {
  return [UNKNOWN_FOLDER, ...(getBotStore()?.get(botId)?.keptFromSearch ? [NO_SEARCH_ORIGIN] : [])];
}

const VERSION = 1;
/** Per bot, before entries of texts that are gone are dropped. */
export const SAVED_FROM_MAX = 5000;

/** `from`: folders, texts it was remembered from, and NO_SEARCH_ORIGIN. */
interface Entry { from: string[]; notPrivate?: true }
type Data = Map<string, Map<string, Entry>>;

const HASH_RE = /^[0-9a-f]{64}$/;
/** A store may put a text's line ends and spaces in order as it saves it. */
const hashOf = (text: string): string => createHash('sha256').update(text.replace(/\s+/g, ' ').trim()).digest('hex');
const foldersIn = (e: Entry): string[] => e.from.filter((o) => !parseSavedTextOrigin(o));

function parse(raw: unknown): Data | null {
  const d = raw as { version?: unknown; bots?: unknown } | null;
  if (!d || typeof d !== 'object' || d.version !== VERSION || !d.bots || typeof d.bots !== 'object') return null;
  const out: Data = new Map();
  for (const [botId, list] of Object.entries(d.bots)) {
    if (!BOT_ID_RE.test(botId) || !Array.isArray(list)) return null;
    const of = new Map<string, Entry>();
    for (const e of list as unknown[]) {
      const [hash, from, open] = Array.isArray(e) ? e as unknown[] : [];
      const names = sanitizeConversationFolders(from);
      if (typeof hash !== 'string' || !HASH_RE.test(hash) || !names || (open !== undefined && open !== true)) return null;
      of.set(hash, { from: names, ...(open ? { notPrivate: true as const } : {}) });
    }
    out.set(botId, of);
  }
  return out;
}

export class SavedFrom {
  /** null: not read yet, or not readable (asked again at the next call). */
  private data: Data | null = null;

  constructor(private readonly wmuxDir: string) {}

  private file(): string {
    return path.join(this.wmuxDir, 'factory', 'saved-from.json');
  }

  private load(): Data | null {
    if (this.data) return this.data;
    try {
      this.data = parse(JSON.parse(readOrBak(this.file())));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') this.data = new Map();
    }
    return this.data;
  }

  /** Past the limit, the oldest whose text is not kept any more and which no
   *  other entry names. */
  private trim(botId: string, of: Map<string, Entry>, all: Data): void {
    if (of.size <= SAVED_FROM_MAX) return;
    const texts = keptTexts(botId);
    if (!texts) return;
    const live = new Set(texts.map(hashOf));
    for (const m of [...all.values(), of]) for (const e of m.values()) for (const o of e.from) live.add(parseSavedTextOrigin(o)?.hash ?? '');
    const last = [...of.keys()].at(-1);
    for (const key of of.keys()) {
      if (of.size <= SAVED_FROM_MAX) break;
      if (key !== last && !live.has(key)) of.delete(key);
    }
  }

  private save(botId: string, of: Map<string, Entry>): boolean {
    const next: Data = new Map(this.load() ?? []);
    this.trim(botId, of, next);
    if (of.size > 0) next.set(botId, of);
    else next.delete(botId);
    try {
      fs.mkdirSync(path.dirname(this.file()), { recursive: true, mode: 0o700 });
      atomicWriteJSONSync(this.file(), {
        version: VERSION,
        bots: Object.fromEntries([...next].map(([id, m]) => [id, [...m].map(([h, e]) => [h, e.from, ...(e.notPrivate ? [true] : [])])])),
      }, { durable: true });
      this.data = next;
      return true;
    } catch (err) {
      console.warn('[factory] saved texts: where they come from could not be saved', err instanceof Error ? err.message : '');
      return false;
    }
  }

  /** `text` is about to be saved. `from`: where the words of the conversation
   *  that saves it come from (originsToSave), null when from no folder;
   *  `made`: the saved texts it is made of, whose folders it takes over, also
   *  of one the owner said is not private: that was about that text only.
   *  False: it may not be saved. */
  saving(botId: string, text: string, from: readonly string[] | null, made: readonly string[] = []): boolean {
    const d = this.load();
    if (!d) return !from && made.length === 0;
    const mine = d.get(botId);
    const key = hashOf(text);
    const had = mine?.get(key);
    const taken = made.map(hashOf).filter((h) => h !== key).flatMap((h) => {
      const e = mine?.get(h);
      if (!e?.notPrivate) return e?.from ?? [];
      return e.from.flatMap((o) => (parseSavedTextOrigin(o) ? this.entryOf(o)?.from.filter((f) => !parseSavedTextOrigin(f)) ?? [UNKNOWN_FOLDER] : [o]));
    });
    const add = [...(from ?? []), ...taken].filter((o) => o !== savedTextOrigin(botId, key));
    if (add.length === 0) return true;
    // The owner's word on exactly this text stands.
    if (had?.notPrivate || (had && add.every((o) => had.from.includes(o)))) return true;
    if (!BOT_ID_RE.test(botId)) return false;
    const of = new Map(mine ?? []);
    of.delete(key);
    of.set(key, { from: fitOrigins([...(had?.from ?? []), ...add], (o) => this.foldersOf(o)) });
    return this.save(botId, of);
  }

  private entryOf(origin: string): Entry | undefined {
    const at = parseSavedTextOrigin(origin);
    return at ? this.load()?.get(at.botId)?.get(at.hash) : undefined;
  }

  /** The folders of a saved text's origin, and NO_SEARCH_ORIGIN; null: the owner said that text is
   *  not private. One that is gone from the record: not known which. */
  foldersOf(origin: string): string[] | null {
    const e = this.entryOf(origin);
    if (!e) return unknownOrigins(parseSavedTextOrigin(origin)?.botId ?? '');
    return e.notPrivate ? null : foldersIn(e);
  }

  /** Where these texts come from, for whoever is given them; null: from no
   *  folder, as far as it is known. One the owner said is not private is named
   *  too: whoever has it follows, should they take that back. */
  of(botId: string, texts: readonly string[]): string[] | null {
    if (texts.length === 0) return null;
    const d = this.load();
    if (!d) return unknownOrigins(botId);
    const out = new Set<string>();
    for (const t of texts) {
      const key = hashOf(t);
      const e = d.get(botId)?.get(key);
      if (!e) continue;
      if (foldersIn(e).length > 0) out.add(savedTextOrigin(botId, key));
      if (!e.notPrivate) for (const o of e.from) if (parseSavedTextOrigin(o)) out.add(o);
    }
    return out.size > 0 ? [...out] : null;
  }

  /** The folders behind them, as things stand now; null: none. */
  folders(botId: string, texts: readonly string[]): string[] | null {
    const from = this.of(botId, texts)?.flatMap((o) => (parseSavedTextOrigin(o) ? this.foldersOf(o) ?? [] : [o])).filter((f) => f !== NO_SEARCH_ORIGIN) ?? [];
    return from.length > 0 ? [...new Set(from)] : null;
  }

  /** The owner says these texts are not private, or takes that back. False: it
   *  could not be saved. */
  setPrivate(botId: string, texts: readonly string[], isPrivate: boolean): boolean {
    const d = this.load();
    if (!d) return false;
    const of = new Map(d.get(botId) ?? []);
    let changed = false;
    for (const key of texts.map(hashOf)) {
      const e = of.get(key);
      if (!e || !e.notPrivate === isPrivate) continue;
      of.set(key, { from: e.from, ...(isPrivate ? {} : { notPrivate: true as const }) });
      changed = true;
    }
    return !changed || this.save(botId, of);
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
  return getSavedFrom(wmuxDir).saving(botId, text, originsToSave(botId), made);
}

let kept: ((botId: string) => readonly string[]) | null = null;
/** Every text a bot has saved now, whose entries stay. */
export function setKeptTexts(fn: ((botId: string) => readonly string[]) | null): void {
  kept = fn;
}
function keptTexts(botId: string): readonly string[] | null {
  try {
    return kept?.(botId) ?? null;
  } catch {
    return null;
  }
}
