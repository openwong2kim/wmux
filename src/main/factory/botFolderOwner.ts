// ─── The owner's side of a bot's work folder ───────────────────────────────
//
// What the main window asks for (shared/botWorkFolder.ts BOT_WORK_FOLDER_IPC,
// main/pipe/handlers/workFolder.rpc.ts): the versions of files kept before a
// bot changed them, putting one back, and copying dropped files in. Nothing
// here overwrites without keeping: a file put back takes the place of one that
// is kept first, and a dropped file whose name is taken gets the next free one.

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sniffRoomImage } from '../../shared/roomAttachments';
import { FOLDER_PUT_LIMITS, type BotWorkFolderPutResult, type BotWorkFolderSimpleResult, type KeptFileView } from '../../shared/botWorkFolder';
import { botFileCopiesDir, keepOwnersVersion } from './botFileCopies';
import { contentHash, readContent, type BotFileRecords } from './botFileRecords';
import { checkBotFolderPath } from './botFolderPath';
import { roomFileName } from './roomFiles';

const ID_RE = /^[0-9a-f]{32}-[0-9a-f]{32}$/;

interface KeptNote {
  path: string;
  hash: string;
  size: number;
  at: number;
}

function readNote(dir: string, id: string): KeptNote | null {
  if (!ID_RE.test(id)) return null;
  try {
    const n = JSON.parse(fs.readFileSync(path.join(dir, `${id}.json`), 'utf8')) as Partial<KeptNote> & { version?: unknown };
    return n.version === 1 && typeof n.path === 'string' && typeof n.hash === 'string' && Number.isSafeInteger(n.size) && Number.isSafeInteger(n.at) ? (n as KeptNote) : null;
  } catch {
    return null;
  }
}

function sizeOf(p: string): number | undefined {
  try {
    return fs.statSync(p, { throwIfNoEntry: false })?.size;
  } catch {
    return undefined;
  }
}

/** The versions kept of a bot's files, newest first, but for one a file holds
 *  now. */
export function keptVersions(wmuxDir: string, botId: string, folder: string | null): KeptFileView[] {
  const dir = botFileCopiesDir(wmuxDir, botId);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out: KeptFileView[] = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const id = name.slice(0, -'.json'.length);
    const n = readNote(dir, id);
    if (!n || !fs.existsSync(path.join(dir, `${id}.bin`))) continue;
    if (folder) {
      // One that cannot be looked at does not hide the rest.
      const now = path.join(folder, n.path);
      if (sizeOf(now) === n.size && readContent(now)?.hash === n.hash) continue;
    }
    out.push({ id, path: n.path, size: n.size, at: n.at });
  }
  return out.sort((a, b) => b.at - a.at);
}

/** Put a kept version back in its place. What is there now is kept first, so
 *  this can be taken back the same way. */
export function restoreVersion(wmuxDir: string, botId: string, folder: string, id: string, records: BotFileRecords): BotWorkFolderSimpleResult {
  const dir = botFileCopiesDir(wmuxDir, botId);
  const n = readNote(dir, id);
  if (!n) return { ok: false, error: 'That version is not kept any more.' };
  try {
    const data = fs.readFileSync(path.join(dir, `${id}.bin`));
    if (contentHash(data) !== n.hash) return { ok: false, error: 'That version cannot be read.' };
    const at = checkBotFolderPath(n.path, folder);
    if (!at.ok) return { ok: false, error: `${n.path} cannot be put back: ${at.reason}.` };
    if (fs.existsSync(at.real)) {
      if (!records.remember(botId, folder, at.real)) return { ok: false, error: 'The file as it is now could not be recorded. Try again.' };
      const failed = keepOwnersVersion(wmuxDir, botId, n.path, at.real);
      if (failed) return { ok: false, error: `The file as it is now could not be kept: ${failed}.` };
    }
    fs.mkdirSync(path.dirname(at.real), { recursive: true });
    const tmp = `${at.real}.${randomUUID().slice(0, 8)}.tmp`;
    fs.writeFileSync(tmp, data, { flag: 'wx' });
    try {
      fs.renameSync(tmp, at.real);
    } catch (err) {
      fs.rmSync(tmp, { force: true });
      throw err;
    }
    // The owner's again: not the bot's to change by itself, and without the
    // mark of what was there (its content is still known, should it have one).
    records.release(botId, n.path);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: `${n.path} could not be put back (${(err as NodeJS.ErrnoException).code ?? 'error'}).` };
  }
}

/** `a.pdf`, `a-2.pdf`, … : the first that is free. */
export function freeName(folder: string, name: string): string {
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let n = 1; ; n += 1) {
    const at = path.join(folder, n === 1 ? name : `${stem}-${n}${ext}`);
    if (!fs.lstatSync(at, { throwIfNoEntry: false })) return at;
  }
}

/** The photos staged on a message, put into the folder instead. The window
 *  names them by path, as it does for the message (room.handler.ts), so they
 *  are held to the same: a local file the app may read, a photo by its bytes. */
export async function putPhotos(folder: string, paths: readonly string[], resolve: (p: string) => Promise<string | null>): Promise<Extract<BotWorkFolderPutResult, { ok: true }>> {
  const real: Array<{ path: string; at: number }> = [];
  const refused: Extract<BotWorkFolderPutResult, { ok: true }>['refused'] = [];
  for (const [at, p] of paths.entries()) {
    const found = await resolve(p).catch(() => null);
    if (found && isPhoto(found)) real.push({ path: found, at });
    else refused.push({ name: roomFileName(path.basename(p)), reason: 'failed', at });
  }
  const r = await putFiles(folder, real.map((p) => p.path));
  return { ...r, refused: [...refused, ...r.refused.map((f) => ({ ...f, at: real[f.at as number].at }))] };
}

function isPhoto(abs: string): boolean {
  let fd: number | null = null;
  try {
    if (!fs.lstatSync(abs).isFile()) return false;
    fd = fs.openSync(abs, 'r');
    const head = Buffer.alloc(16);
    fs.readSync(fd, head, 0, head.length, 0);
    return sniffRoomImage(head) !== null;
  } catch {
    return false;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

/** Copy the files the owner dropped into the folder. */
export async function putFiles(folder: string, paths: readonly string[]): Promise<Extract<BotWorkFolderPutResult, { ok: true }>> {
  const put: string[] = [];
  const refused: Extract<BotWorkFolderPutResult, { ok: true }>['refused'] = [];
  for (const [at, source] of paths.entries()) {
    const name = roomFileName(path.basename(source));
    if (put.length >= FOLDER_PUT_LIMITS.FILES) { refused.push({ name, reason: 'count', at }); continue; }
    try {
      const st = fs.statSync(source);
      if (!st.isFile()) { refused.push({ name, reason: 'folder', at }); continue; }
      if (st.size > FOLDER_PUT_LIMITS.FILE_BYTES) { refused.push({ name, reason: 'size', at }); continue; }
      const to = freeName(folder, name || 'file');
      await fs.promises.copyFile(source, to, fs.constants.COPYFILE_EXCL);
      put.push(path.basename(to));
    } catch {
      refused.push({ name, reason: 'failed', at });
    }
  }
  return { ok: true, put, refused };
}
