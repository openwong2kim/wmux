// ─── The files a bot made: the list and one file of it (main) ──────────────
//
// shared/botFilesList.ts. Read from records that exist, nothing is stored for
// it: the room's kept cards (files, and routineRun for a report), and the
// record of what the bot wrote in its work folder (botFileRecords.ts).
//
// From the folder only what the bot made and nobody changed since, as its
// record says; a file whose size is another one now is the owner's work. A
// file that is gone is not listed. A file both on a card and in the folder
// (same name, same size) is listed once, as the card's: that copy stays.
//
// A folder file is opened only when its record is there, by the checks a
// write goes through (botFolderPath.ts) and without following a link.

import fs from 'node:fs';
import path from 'node:path';
import { BOT_FILES_LIST_MAX, type BotFileReadResult, type BotFileRef, type BotFileRow, type BotFilesList } from '../../shared/botFilesList';
import { ROOM_FILE_LIMITS } from '../../shared/roomFiles';
import type { RoomCard } from '../../shared/room';
import type { BotFileRecord, BotFileRecords } from './botFileRecords';
import { checkBotFolderPath } from './botFolderPath';
import { isRoomFileText, readRegularFile, roomFileMediaType, roomFileName } from './roomFiles';

const REPORT_TYPE = 'text/markdown';
/** The kinds a routine reports with: what it says, not what it asks. */
const REPORT_KINDS: ReadonlySet<RoomCard['kind']> = new Set<RoomCard['kind']>(['opinion', 'status']);
/** Folder files looked at in one go, before main does something else. */
const BATCH = 50;

export interface BotFilesSources {
  /** The owner's view of the bot's cards (RoomWriter.ownerCards). */
  cards: { cards: readonly RoomCard[]; whole: boolean };
  /** The bot's work folder; null: it has none, or the bot was removed. */
  folder: string | null;
  /** What it made there; null: the record could not be read. */
  made: readonly BotFileRecord[] | null;
}

const isReport = (c: RoomCard): boolean => !!c.routineRun && !!c.body && REPORT_KINDS.has(c.kind);

/** The rows of the bot's cards: every file on one, and for each run of a
 *  routine its last words. Pure. */
export function cardRows(cards: readonly RoomCard[]): BotFileRow[] {
  const rows: BotFileRow[] = [];
  const reports = new Map<string, RoomCard>();
  for (const c of cards) {
    for (const { id, ...file } of c.files ?? []) rows.push({ ref: { kind: 'card', workspaceId: c.workspaceId, fileId: id }, file, at: c.at, threadId: c.threadId });
    if (isReport(c) && c.routineRun) reports.set(c.routineRun.wakeId, c);
  }
  for (const c of reports.values()) {
    rows.push({ ref: { kind: 'report', workspaceId: c.workspaceId, cardId: c.id }, file: { name: c.routineRun?.title ?? c.title, mediaType: REPORT_TYPE, bytes: Buffer.byteLength(c.body ?? '') }, at: c.at, threadId: c.threadId });
  }
  return rows;
}

const sameFile = (f: { name: string; bytes: number }): string => `${f.bytes}\n${f.name}`;

async function folderRow(folder: string, r: BotFileRecord): Promise<BotFileRow | null> {
  const st = await fs.promises.lstat(path.join(folder, r.path)).catch(() => null);
  if (!st?.isFile() || (r.size !== undefined && st.size !== r.size) || !checkBotFolderPath(r.path, folder).ok) return null;
  const name = roomFileName(r.path);
  return name ? { ref: { kind: 'folder', path: r.path }, file: { name, mediaType: roomFileMediaType(name), bytes: st.size }, at: r.at } : null;
}

export async function listBotFiles(s: BotFilesSources): Promise<BotFilesList> {
  const rows = cardRows(s.cards.cards);
  const onCards = new Set(rows.filter((r) => r.ref.kind === 'card').map((r) => sameFile(r.file)));
  const made = [...(s.made ?? [])].sort((a, b) => b.at - a.at);
  let found = 0;
  let at = 0;
  if (s.folder) {
    for (; at < made.length && found <= BOT_FILES_LIST_MAX; at += BATCH) {
      const folder = s.folder;
      for (const row of await Promise.all(made.slice(at, at + BATCH).map((r) => folderRow(folder, r)))) {
        if (!row || onCards.has(sameFile(row.file))) continue;
        rows.push(row);
        found += 1;
      }
    }
  }
  rows.sort((a, b) => b.at - a.at);
  return {
    ok: true,
    rows: rows.slice(0, BOT_FILES_LIST_MAX),
    ...(rows.length > BOT_FILES_LIST_MAX ? { more: true as const } : {}),
    ...(!s.cards.whole || s.made === null ? { partial: true as const } : {}),
  };
}

const GONE = { ok: false as const, error: 'the file is no longer there' };

/** Where a folder file the bot made is, or null: no record of it, it is gone,
 *  or it is not a plain file of the folder. */
export function madeFilePath(records: Pick<BotFileRecords, 'get'>, botId: string, folder: string, rel: string): string | null {
  if (!records.get(botId, rel)?.made || !fs.lstatSync(path.join(folder, rel), { throwIfNoEntry: false })) return null;
  const at = checkBotFolderPath(rel, folder);
  return at.ok ? at.real : null;
}

/** One file of the folder, or a report's text. */
export function readBotFile(ref: BotFileRef, from: { card: (workspaceId: string, cardId: string) => RoomCard | null; path: (rel: string) => string | null }): BotFileReadResult {
  if (ref.kind === 'report') {
    const card = from.card(ref.workspaceId, ref.cardId);
    if (!card || !isReport(card)) return GONE;
    const text = card.body ?? '';
    return { ok: true, file: { id: card.id, name: card.routineRun?.title ?? card.title, mediaType: REPORT_TYPE, bytes: Buffer.byteLength(text) }, text };
  }
  const abs = ref.kind === 'folder' ? from.path(ref.path) : null;
  if (!abs || ref.kind !== 'folder') return GONE;
  const name = roomFileName(ref.path);
  const bytes = fs.lstatSync(abs, { throwIfNoEntry: false })?.size;
  if (bytes === undefined || !name) return GONE;
  const file = { id: ref.path, name, mediaType: roomFileMediaType(name), bytes };
  if (bytes > ROOM_FILE_LIMITS.MAX_BYTES) return { ok: true, file, tooBig: true };
  const data = readRegularFile(abs, ROOM_FILE_LIMITS.MAX_BYTES);
  if (!data) return GONE;
  return isRoomFileText(file.mediaType)
    ? { ok: true, file, text: data.toString('utf8') }
    : { ok: true, file, dataUrl: `data:${file.mediaType};base64,${data.toString('base64')}` };
}
