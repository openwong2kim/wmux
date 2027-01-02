// ─── The files a bot made: the list and one file of it (main) ──────────────
//
// shared/botFilesList.ts. Read from records that exist, nothing is stored for
// it: the room's kept cards (files, and routineRun for a report), and the
// record of what the bot wrote in its work folder (botFileRecords.ts).
//
// From the folder only what the bot made and nobody changed since, as its
// record says; a file whose size is another one now is the owner's work. A
// file that is gone is not listed. A file both on a card and in the folder
// (same name, same content) is listed once, as the card's: that copy stays.
// What a command of the bot's wrote is in no record, so not here either: the
// list says so. A folder that is not there (its drive is away) is not empty.
//
// The list and what it opens are for the owner's window alone (the main
// window's IPC): no tool, fact or prompt hands any of it to a bot, since a
// signed-in task's file on a message is in it like any other.
//
// A folder file is opened only when its record is there, by the checks a
// write goes through (botFolderPath.ts) and without following a link.

import fs from 'node:fs';
import path from 'node:path';
import { BOT_FILES_LIST_MAX, type BotFileReadResult, type BotFileRef, type BotFileRow, type BotFilesList } from '../../shared/botFilesList';
import { ROOM_FILE_LIMITS } from '../../shared/roomFiles';
import { isQuietNotice, type RoomCard } from '../../shared/room';
import { withoutMessageLinks } from '../../shared/messageLink';
import { contentHash, type BotFileRecord, type BotFileRecords } from './botFileRecords';
import { checkBotFolderPath } from './botFolderPath';
import { isRoomFileText, readRegularFile, roomFileMediaType, roomFileName } from './roomFiles';

const REPORT_TYPE = 'text/markdown';
/** The kinds a routine reports with: what it says, not what it asks or hands out. */
const REPORT_KINDS: ReadonlySet<RoomCard['kind']> = new Set<RoomCard['kind']>(['status', 'triage', 'verdict', 'report', 'opinion']);
/** Folder files looked at in one go, before main does something else. */
const BATCH = 50;

export interface BotFilesSources {
  /** The owner's view of the bot's cards (RoomWriter.ownerCards). */
  cards: { cards: readonly RoomCard[]; whole: boolean };
  /** The bot's work folder; null: it has none, or the bot was removed. */
  folder: string | null;
  /** What it made there; null: the record could not be read. */
  made: readonly BotFileRecord[] | null;
  /** The stored copy of a card's file, or null. */
  copy: (workspaceId: string, fileId: string) => Buffer | null;
}

/** The bot's own card, or the report wmux brought for a routine of its that
 *  reads apps (appRoutines.ts). */
export const cardOfBot = (c: RoomCard, botId: string): boolean => (c.actor.kind === 'bot' ? c.actor.botId === botId : c.actor.kind === 'system' && !!c.routineRun && c.refs?.botId === botId);

const isReport = (c: RoomCard): boolean => !!c.routineRun && REPORT_KINDS.has(c.kind) && !isQuietNotice(c);
/** What the card says: a title may be all of it, or the body's first line too.
 *  As a file it may be saved elsewhere, so a link to a message is its label. */
function reportText(card: RoomCard): string {
  const c = { title: withoutMessageLinks(card.title), body: withoutMessageLinks(card.body ?? '') };
  if (!c.body) return c.title;
  const first = c.body.trimStart().split('\n', 1)[0].replace(/^[#*\s]+|[*\s]+$/g, '');
  return first === c.title ? c.body : `${c.title}\n\n${c.body}`;
}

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
    rows.push({ ref: { kind: 'report', workspaceId: c.workspaceId, cardId: c.id }, file: { name: c.routineRun?.title ?? c.title, mediaType: REPORT_TYPE, bytes: Buffer.byteLength(reportText(c)) }, at: c.at, threadId: c.threadId });
  }
  return rows;
}

const sameFile = (f: { name: string; bytes: number }): string => `${f.bytes}\n${f.name}`;

/** Stored copies never change, so each is hashed once. */
const copyHashes = new Map<string, string | null>();
function copyHash(s: BotFilesSources, ref: BotFileRef): string | null {
  if (ref.kind !== 'card') return null;
  let hash = copyHashes.get(ref.fileId);
  if (hash === undefined) {
    const data = s.copy(ref.workspaceId, ref.fileId);
    if (!data) return null;
    hash = contentHash(data);
    if (copyHashes.size >= 2 * BOT_FILES_LIST_MAX) copyHashes.clear();
    copyHashes.set(ref.fileId, hash);
  }
  return hash;
}

const isGone = (err: unknown): boolean => ['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException).code ?? '');

/** null: not a file of the bot's (any more); 'unread': it could not be looked at. */
async function folderRow(folder: string, r: BotFileRecord): Promise<BotFileRow | 'unread' | null> {
  const st = await fs.promises.lstat(path.join(folder, r.path)).catch((err: unknown) => (isGone(err) ? null : 'unread' as const));
  if (st === 'unread') return st;
  if (!st?.isFile() || (r.size !== undefined && st.size !== r.size) || !checkBotFolderPath(r.path, folder).ok) return null;
  const name = roomFileName(r.path);
  return name ? { ref: { kind: 'folder', path: r.path }, file: { name, mediaType: roomFileMediaType(name), bytes: st.size }, at: r.at } : null;
}

export async function listBotFiles(s: BotFilesSources): Promise<BotFilesList> {
  const rows = cardRows(s.cards.cards);
  const onCards = new Map<string, BotFileRef[]>();
  for (const r of rows) if (r.ref.kind === 'card') onCards.set(sameFile(r.file), [...(onCards.get(sameFile(r.file)) ?? []), r.ref]);
  const made = [...(s.made ?? [])].sort((a, b) => b.at - a.at);
  const there = !s.folder || made.length === 0 || await fs.promises.stat(s.folder).then((st) => st.isDirectory(), () => false);
  let unread = s.made === null || !there;
  let found = 0;
  let at = 0;
  if (s.folder && there) {
    for (; at < made.length && found <= BOT_FILES_LIST_MAX; at += BATCH) {
      const folder = s.folder;
      const batch = made.slice(at, at + BATCH);
      for (const [i, row] of (await Promise.all(batch.map((r) => folderRow(folder, r)))).entries()) {
        if (row === 'unread') unread = true;
        if (!row || row === 'unread') continue;
        const { hash } = batch[i];
        if (hash && onCards.get(sameFile(row.file))?.some((ref) => copyHash(s, ref) === hash)) continue;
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
    ...(!s.cards.whole || unread ? { partial: true as const } : {}),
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
    const text = reportText(card);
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
