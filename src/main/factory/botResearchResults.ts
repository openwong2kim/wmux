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
import { readContentAsync, type BotFileRecords, type PendingWrite } from './botFileRecords';
import { freeName } from './botFolderOwner';
import { checkBotFolderPath } from './botFolderPath';
import { workFolderName } from './botWorkFolder';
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

/** Copy the files an ended research task hands over. `done`: false when one
 *  could not be copied now and is worth another try. A file that is there
 *  already is not copied twice; one that has no room stays out. */
export async function keepResearchResults(
  entry: LedgerEntry,
  taskFolder: string,
  to: { botId: string; folder: string; records: BotFileRecords },
): Promise<{ put: string[]; done: boolean }> {
  const put: string[] = [];
  if (taskSignedIn(entry)) return { put, done: true };
  const { files } = reportFiles(entry, taskFolder, FOLDER_PUT_LIMITS.FILES);
  const dir = resultsFolderName(entry.title, entry.updatedAt);
  let left = Math.min(RESULTS_BYTES, ROUTINE_WRITE_LIMITS.TOTAL - to.records.madeBytes(to.botId, to.folder));
  let done = true;
  for (const file of files) {
    const name = shortName(dir, path.basename(file));
    let call: PendingWrite | null = null;
    let at: { rel: string; abs: string } | null = null;
    try {
      const { size } = await fs.promises.stat(file);
      if (size > left || outsideNameRefusal(path.join(dir, name), true)) continue;
      const folder = checkBotFolderPath(dir, to.folder, undefined, { directory: true });
      if (!folder.ok) return { put, done: false };
      await fs.promises.mkdir(folder.real, { recursive: true });
      const same = path.join(folder.real, name);
      const content = await readContentAsync(file);
      if (!content) { done = false; continue; }
      if (fs.statSync(same, { throwIfNoEntry: false })?.size === size && (await readContentAsync(same))?.hash === content.hash) continue;
      const abs = freeName(folder.real, name);
      at = { rel: path.relative(to.folder, abs), abs };
      // Known by content before it is there: whatever happens to the record of
      // its path meanwhile (a turn that begins, the bot deleted), it is marked.
      call = to.records.writing(to.botId, at.rel, abs, { outside: true, holds: content });
      if (!call) return { put, done: false };
      await fs.promises.copyFile(file, abs, fs.constants.COPYFILE_EXCL);
      to.records.ended(to.botId, at.rel, abs, call, 'done', await readContentAsync(abs));
      put.push(at.rel);
      left -= size;
    } catch (err) {
      done = false;
      if (call && at) {
        // Half a copy is nobody's file; one that took the name meanwhile is
        // somebody's.
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') fs.rmSync(at.abs, { force: true });
        to.records.ended(to.botId, at.rel, at.abs, call, 'failed', null);
      }
    }
  }
  return { put, done };
}
