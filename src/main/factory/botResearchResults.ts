// ─── A research task's files, in its bot's work folder ─────────────────────
//
// A research task writes in a scratch folder that goes after a while
// (taskFolderCleanup.ts). The files its report names are copied to
// `<work folder>/<date title>/` when it ends, so the owner finds them where
// the bot keeps its files. Not those of a task that used a signed-in
// connection, whose data stays out of the folder, and none that a double
// click runs. What a task found is outside text: every copy is recorded so
// before it is made (botFileRecords.ts), and reading one marks the bot's
// conversation as reading any such file does.

import fs from 'node:fs';
import path from 'node:path';
import { taskSignedIn, type LedgerEntry } from '../../shared/ledger';
import { FOLDER_PUT_LIMITS } from '../../shared/botWorkFolder';
import { OUTSIDE_NAME_LIMITS, outsideNameRefusal, ROUTINE_WRITE_LIMITS } from './botFiles';
import { botCommandsEnabled } from './botCommandRules';
import { getBotFileRecords, readContentAsync, type BotFileRecords, type PendingWrite } from './botFileRecords';
import type { BotStore } from './botStore';
import { freeName } from './botFolderOwner';
import { checkBotFolderPath } from './botFolderPath';
import { ensureBotWorkFolder, workFolderName } from './botWorkFolder';
import { reportFiles } from './taskFolderCleanup';

const TITLE_MAX = 30;
/** What one task's files take, all together. */
export const RESULTS_BYTES = 200 * 1024 * 1024;

/** `2026-12-24 Compare the pumps`. Pure. */
export function resultsFolderName(title: string, at: number): string {
  const d = new Date(at);
  const two = (n: number): string => String(n).padStart(2, '0');
  const name = [...workFolderName(title)].slice(0, TITLE_MAX).join('').replace(/[. ]+$/, '');
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${name}`;
}

/** `name` as short as a new file with outside text may be named in `dir`,
 *  with room for the number a taken name gets. Pure. */
export function shortName(dir: string, name: string): string {
  const ext = path.extname(name);
  const room = OUTSIDE_NAME_LIMITS.PATH - dir.length - 1 - ext.length - 4;
  return `${name.slice(0, name.length - ext.length).slice(0, Math.max(room, 1)).replace(/[. ]+$/, '') || 'file'}${ext}`;
}

/** Where `content` is already, as `name` or one of its numbered copies. */
async function hasCopy(folder: string, name: string, content: { hash: string; size: number }): Promise<boolean> {
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let n = 1; ; n += 1) {
    const at = path.join(folder, n === 1 ? name : `${stem}-${n}${ext}`);
    const st = fs.lstatSync(at, { throwIfNoEntry: false });
    if (!st) return false;
    if (st.isFile() && st.size === content.size && (await readContentAsync(at))?.hash === content.hash) return true;
  }
}

/** Copy the files an ended research task hands over. `done`: false when one
 *  could not be copied now and is worth another try. A file that is there
 *  already is not copied twice, and counts toward what the task may take; one
 *  that has no room stays out. */
export async function keepResearchResults(
  entry: LedgerEntry,
  taskFolder: string,
  to: { botId: string; folder: string; records: BotFileRecords },
): Promise<{ put: string[]; done: boolean }> {
  const put: string[] = [];
  if (taskSignedIn(entry)) return { put, done: true };
  const { files } = reportFiles(entry, taskFolder, FOLDER_PUT_LIMITS.FILES);
  const dir = resultsFolderName(entry.title, entry.updatedAt);
  let done = true;
  let had = 0;
  const todo: Array<{ file: string; name: string; content: { hash: string; size: number } }> = [];
  for (const file of files) {
    const name = shortName(dir, path.basename(file));
    try {
      if ((await fs.promises.stat(file)).size > RESULTS_BYTES || outsideNameRefusal(path.join(dir, name), true)) continue;
      const folder = checkBotFolderPath(dir, to.folder, undefined, { directory: true });
      if (!folder.ok) return { put, done: false };
      const content = await readContentAsync(file);
      if (!content) done = false;
      else if (await hasCopy(folder.real, name, content)) had += content.size;
      else todo.push({ file, name, content });
    } catch {
      done = false;
    }
  }
  let left = Math.min(RESULTS_BYTES - had, ROUTINE_WRITE_LIMITS.TOTAL - to.records.madeBytes(to.botId, to.folder));
  for (const { file, name, content } of todo) {
    if (content.size > left) continue;
    let call: PendingWrite | null = null;
    let at: { rel: string; abs: string } | null = null;
    // Whether the file at the new place is this copy's.
    let mine = false;
    try {
      const folder = checkBotFolderPath(dir, to.folder, undefined, { directory: true });
      if (!folder.ok) return { put, done: false };
      await fs.promises.mkdir(folder.real, { recursive: true });
      const abs = freeName(folder.real, name);
      at = { rel: path.relative(to.folder, abs), abs };
      // Known by content before it is there: whatever happens to the record of
      // its path meanwhile (a turn that begins, the bot deleted), it is marked.
      call = to.records.writing(to.botId, at.rel, abs, { outside: true, folders: entry.dispatch?.readFolders ?? null, holds: content });
      if (!call) return { put, done: false };
      // Its own from here: another file that took the name meanwhile fails this.
      await (await fs.promises.open(abs, 'wx')).close();
      mine = true;
      await fs.promises.copyFile(file, abs);
      to.records.ended(to.botId, at.rel, abs, call, 'done', await readContentAsync(abs));
      put.push(at.rel);
      left -= content.size;
    } catch {
      done = false;
      if (call && at) {
        // Half a copy is nobody's file.
        if (mine) fs.rmSync(at.abs, { force: true });
        to.records.ended(to.botId, at.rel, at.abs, call, 'failed', null);
      }
    }
  }
  return { put, done };
}

/** The same for the task's bot, in its own work folder. False: worth another
 *  try. `store`: null until the bots are read. */
export async function keepResultsForBot(store: Pick<BotStore, 'get' | 'setFolder'> | null, entry: LedgerEntry, taskFolder: string): Promise<boolean> {
  if (!store) return false;
  const bot = store.get(entry.dispatch?.origin.botId ?? '');
  // Switched off, the bot keeps no files: the owner may not want a folder.
  if (!bot || bot.engine.kind !== 'claude-sdk' || !botCommandsEnabled(bot.id)) return true;
  const f = ensureBotWorkFolder(bot, (made) => store.setFolder(bot.id, made).ok);
  return f.ok && (await keepResearchResults(entry, taskFolder, { botId: bot.id, folder: f.path, records: getBotFileRecords() })).done;
}
