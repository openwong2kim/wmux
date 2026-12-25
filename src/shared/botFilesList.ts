// ─── The files a bot made, in one list ─────────────────────────────────────
//
// What the Files list beside a bot's chat shows (main/factory/botFilesList.ts
// reads it, renderer/components/Bots/BotsFilesList.tsx draws it): the files on
// the bot's messages, those it made in its work folder, and the messages its
// routines reported with. Main-window IPC (BOT_WORK_FOLDER_IPC files, fileRead,
// fileReveal). A row names a file by where main finds it, never by a path on
// the disk: a folder file by its path below the bot's own folder.
import type { RoomFile, RoomFileReadResult } from './roomFiles';

export type BotFileRef =
  /** A stored copy on a card of the room (ROOM_FILE_READ opens it). */
  | { kind: 'card'; workspaceId: string; fileId: string }
  /** Below the bot's work folder, with `/`. */
  | { kind: 'folder'; path: string }
  /** The text of a card one of its routines wrote. */
  | { kind: 'report'; workspaceId: string; cardId: string };

export interface BotFileRow {
  ref: BotFileRef;
  /** A report's `name` is its routine's title. */
  file: Omit<RoomFile, 'id'>;
  at: number;
  /** The thread of the card, for a card's file and a report. */
  threadId?: string;
}

export const BOT_FILES_LIST_MAX = 500;

export type BotFilesList =
  | {
      ok: true;
      /** Newest first. */
      rows: BotFileRow[];
      /** There are older ones than BOT_FILES_LIST_MAX. */
      more?: true;
      /** The room's cards, the folder or the record of it could not be read:
       *  what is missing is not known. */
      partial?: true;
    }
  | { ok: false; error: string };

export interface BotFilesListRequest {
  botId: string;
  /** Whose room holds its cards: a removed bot has no profile that says. */
  workspaceId: string;
}

export interface BotFileRequest {
  botId: string;
  ref: BotFileRef;
}

/** As a room file's read; `tooBig`: listed, and too big to show here. */
export type BotFileReadResult = RoomFileReadResult | { ok: true; file: RoomFile; tooBig: true };
