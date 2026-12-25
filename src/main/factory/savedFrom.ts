// ─── Which connected folders a bot's saved texts come from ─────────────────
//
// A conversation that read a folder the owner connected can save text that
// comes back in a later one: a note, a work item's words, a routine's prompt,
// the bot's job. Main records beside them, by the hash of the text as it is
// stored, the folders that conversation had read; whoever is given the text
// again has read in those folders too (conversationMarks.ts noteFoldersShown).
// One entry per text and bot, wherever the text is kept.
//
// The owner can say that a text is not private: its entry stays, and brings
// nothing any more. A changed text is another one. Text the owner approved on
// a card, whole, has no entry (a skill, the owner's profile).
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
import { BOT_ID_RE } from '../../shared/bot';
import { sanitizeConversationFolders } from '../../shared/room';

const VERSION = 1;
/** Per bot. Its notes, items, routines and job hold a few hundred texts at
 *  most, so the oldest entries past this are of texts long gone. */
export const SAVED_FROM_MAX = 5000;

interface Entry { folders: string[]; notPrivate?: true }
type Data = Map<string, Map<string, Entry>>;

const HASH_RE = /^[0-9a-f]{64}$/;
const hashOf = (text: string): string => createHash('sha256').update(text.trim()).digest('hex');

function parse(raw: unknown): Data | null {
  const d = raw as { version?: unknown; bots?: unknown } | null;
  if (!d || typeof d !== 'object' || d.version !== VERSION || !d.bots || typeof d.bots !== 'object') return null;
  const out: Data = new Map();
  for (const [botId, list] of Object.entries(d.bots)) {
    if (!BOT_ID_RE.test(botId) || !Array.isArray(list)) return null;
    const of = new Map<string, Entry>();
    for (const e of list as unknown[]) {
      const [hash, folders, open] = Array.isArray(e) ? e as unknown[] : [];
      const names = sanitizeConversationFolders(folders);
      if (typeof hash !== 'string' || !HASH_RE.test(hash) || !names || (open !== undefined && open !== true)) return null;
      of.set(hash, { folders: names, ...(open ? { notPrivate: true as const } : {}) });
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
        bots: Object.fromEntries([...next].map(([id, m]) => [id, [...m].map(([h, e]) => [h, e.folders, ...(e.notPrivate ? [true] : [])])])),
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
   *  private: that was about that text only.
   *  False: it may not be saved. */
  saving(botId: string, text: string, folders: readonly string[] | null, made: readonly string[] = []): boolean {
    const before = this.from(botId, made, true);
    if (!folders && !before) return true;
    const d = this.load();
    if (!d || !BOT_ID_RE.test(botId)) return false;
    const of = new Map(d.get(botId) ?? []);
    const key = hashOf(text);
    const had = of.get(key);
    const all = sanitizeConversationFolders([...(had?.folders ?? []), ...(folders ?? []), ...(before ?? [])]) ?? [];
    // The owner's word on exactly this text stands.
    if (had && (had.notPrivate || all.length === had.folders.length)) return true;
    of.delete(key);
    of.set(key, { folders: all });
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

  /** The owner says `text` is not private. False: it could not be saved. */
  notPrivate(botId: string, text: string): boolean {
    const d = this.load();
    const had = d?.get(botId)?.get(hashOf(text));
    if (!d || !had) return d !== null;
    return had.notPrivate === true || this.save(botId, new Map(d.get(botId)).set(hashOf(text), { ...had, notPrivate: true }));
  }

  /** The bots that are gone take their entries along. */
  keepOnly(has: (botId: string) => boolean): void {
    for (const botId of [...(this.load()?.keys() ?? [])]) if (!has(botId)) this.save(botId, new Map());
  }
}

let current: SavedFrom | null = null;
export function getSavedFrom(): SavedFrom {
  current ??= new SavedFrom(getWmuxDir());
  return current;
}
/** Tests only. */
export function setSavedFrom(next: SavedFrom | null): void {
  current = next;
}
