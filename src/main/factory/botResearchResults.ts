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
import { outsideNameRefusal } from './botFiles';
import { readContent, type BotFileRecords } from './botFileRecords';
import { freeName } from './botFolderOwner';
import { checkBotFolderPath } from './botFolderPath';
import { workFolderName } from './botWorkFolder';
import { reportFiles } from './taskFolderCleanup';

const TITLE_MAX = 40;

/** `2026-12-24 Compare the pumps`. Pure. */
export function resultsFolderName(title: string, at: number): string {
  const d = new Date(at);
  const two = (n: number): string => String(n).padStart(2, '0');
  const name = [...workFolderName(title)].slice(0, TITLE_MAX).join('').replace(/[. ]+$/, '');
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${name}`;
}

/** Copy the files an ended research task hands over. Returns their paths
 *  below the work folder. A file that is there already is not copied twice. */
export async function keepResearchResults(
  entry: LedgerEntry,
  taskFolder: string,
  to: { botId: string; folder: string; records: BotFileRecords },
): Promise<string[]> {
  if (taskSignedIn(entry)) return [];
  const { files } = reportFiles(entry, taskFolder, FOLDER_PUT_LIMITS.FILES);
  const out: string[] = [];
  const dir = resultsFolderName(entry.title, entry.updatedAt);
  for (const file of files) {
    const name = path.basename(file);
    const st = fs.statSync(file);
    if (st.size > FOLDER_PUT_LIMITS.FILE_BYTES || outsideNameRefusal(path.join(dir, name), false)) continue;
    const at = checkBotFolderPath(dir, to.folder, undefined, { directory: true });
    if (!at.ok) return out;
    fs.mkdirSync(at.real, { recursive: true });
    const same = path.join(at.real, name);
    const content = readContent(file);
    if (content && readContent(same)?.hash === content.hash) continue;
    const abs = freeName(at.real, name);
    const rel = path.relative(to.folder, abs);
    const call = to.records.writing(to.botId, rel, abs, { outside: true });
    if (!call) return out;
    let done = false;
    try {
      await fs.promises.copyFile(file, abs, fs.constants.COPYFILE_EXCL);
      done = true;
      out.push(rel);
    } finally {
      to.records.ended(to.botId, rel, abs, call, done ? 'done' : 'failed');
    }
  }
  return out;
}
