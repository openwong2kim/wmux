// ─── A bot as a file — the main window's export and "Add from a file…" ─────
//
// (shared/botPackage.ts, main/factory/botPackage.ts.) Main window only.
// Every path comes from main's own native dialog: the renderer never sends
// a path or a file's text. A parsed file waits in main behind a token bound
// to the window that asked, taken once by Add.

import fs from 'node:fs';
import path from 'node:path';
import { dialog, type BrowserWindow, type OpenDialogOptions, type SaveDialogOptions } from 'electron';
import { ROOM_LIMITS } from '../../../shared/room';
import { SKILL_LIMITS } from '../../../shared/botSkill';
import type { BotProfile } from '../../../shared/bot';
import {
  BOT_PACKAGE_EXTENSION,
  BOT_PACKAGE_LIMITS,
  botPackageFileName,
  type BotExportPreviewResult,
  type BotExportResult,
  type BotImportPickResult,
  type BotImportResult,
} from '../../../shared/botPackage';
import { addBotFromPackage, BotPackageTokens, buildBotPackage, readBotPackage } from '../../factory/botPackage';
import { getBotStore } from '../../factory/botStore';
import { getBotSkillStore, skillFilesDiff } from '../../factory/botSkills';
import { getConnectorStore } from '../../factory/connectorStore';
import { getApprovalService, skillCardLines, type ImportOrigin } from '../../factory/approvals';
import { redactStoredSecrets } from '../../factory/secretRedaction';
import { offerImportedSkills } from '../../pipe/handlers/skill.rpc';
import { assertNotLiveWmuxPath, dataSuffix } from '../../../shared/constants';
import { cdpTestOptIn } from '../../browser-session/cdpTestOptIn';
import { isMainWindowSender } from '../mainWindowSender';
import { BOT_EVENT } from '../../../shared/bot';
import { randomUUID } from 'node:crypto';
import { BOT_IMPORT_APP_NAMES, type BotImportAppsListResult } from '../../../shared/botImportApps';
import { entryOf, findImportableBots, homeDir, markFound, readAppBot, type FindDeps, type FoundBot } from '../../factory/botImportApps';

const NOT_OPERATOR = { ok: false as const, code: 'refused' as const, message: 'Only the wmux window can do this.' };
/** The longest first line an imported skill's card may carry (a file name
 *  of 80 characters). */
const IMPORT_REASON_ROOM = 'This skill came with the file "" you added. Nothing loads until you approve it.'.length + 80;

/** Whether a skill's files fit its approval card. */
export function skillFitsCard(files: { content: string; references: Array<{ name: string; content: string }> }): boolean {
  const diff = skillFilesDiff(null, files);
  // The proposal's own cap (BotSkillStore.prepareProposal), then the card's.
  if (diff.length > SKILL_LIMITS.DIFF_MAX) return false;
  const lines = skillCardLines(false, diff, ROOM_LIMITS.CARD_BODY_MAX - IMPORT_REASON_ROOM - 1);
  return !!lines && redactStoredSecrets(lines.join('\n')).length + IMPORT_REASON_ROOM + 1 <= ROOM_LIMITS.CARD_BODY_MAX;
}

/** Read at most BYTES of a regular file (not a link): its text, or why not. */
export function readBotFile(filePath: string): { ok: true; text: string } | { ok: false; message: string } {
  let fd: number | null = null;
  try {
    const st = fs.lstatSync(filePath);
    if (!st.isFile()) return { ok: false, message: 'Pick a bot file, not a folder or a link.' };
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(BOT_PACKAGE_LIMITS.BYTES + 1);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    if (n > BOT_PACKAGE_LIMITS.BYTES) return { ok: false, message: 'This file is too large to be a wmux bot file.' };
    return { ok: true, text: buf.subarray(0, n).toString('utf8') };
  } catch {
    return { ok: false, message: 'The file could not be read.' };
  } finally {
    if (fd !== null) try { fs.closeSync(fd); } catch { /* already closed */ }
  }
}

/** A test harness's file for main's open or save dialog (`WMUX_TEST_BOT_FILE`,
 *  `WMUX_TEST_BOT_SAVE`; a skill's file or folder, `WMUX_TEST_SKILL_PATH`): only with the harness's env opt-in
 *  (`WMUX_TEST_CDP_PORT=1`) on a suffixed, non-portable instance
 *  (cdpTestOptIn's env and suffix rules), so the default instance and a
 *  portable copy never skip the dialog. */
export function harnessPath(name: 'WMUX_TEST_BOT_FILE' | 'WMUX_TEST_BOT_SAVE' | 'WMUX_TEST_SKILL_PATH', env: NodeJS.ProcessEnv = process.env, suffix: string = dataSuffix()): string | null {
  const v = env[name];
  if (!v || !path.isAbsolute(v)) return null;
  return cdpTestOptIn({ env, suffix, cdpEnabled: true }) ? v : null;
}

export interface BotPackageHandlerDeps {
  store?: typeof getBotStore;
  pickOpen?: (win: BrowserWindow | null) => Promise<string | null>;
  pickSave?: (win: BrowserWindow | null, suggested: string) => Promise<string | null>;
  offer?: (bot: BotProfile, skills: Parameters<typeof offerImportedSkills>[2], from: ImportOrigin) => number;
  tokens?: BotPackageTokens;
  optOut?: (botId: string) => boolean;
  /** Finding other apps' bots: home and env (tests). */
  findDeps?: () => FindDeps;
}

function gather(botId: unknown, store: ReturnType<typeof getBotStore>) {
  const bot = typeof botId === 'string' ? store?.get(botId) ?? null : null;
  if (!bot) return null;
  // Approved, hash-checked versions only; never a proposal, never notes.
  const skills = getBotSkillStore()?.approved(bot.id) ?? [];
  const library = getConnectorStore()?.list() ?? [];
  return buildBotPackage(bot, skills, library, { cardFits: skillFitsCard, storedSecret: (text) => redactStoredSecrets(text) !== text });
}

export function createBotPackageHandlers(getWindow: () => BrowserWindow | null, deps: BotPackageHandlerDeps = {}) {
  const storeOf = deps.store ?? getBotStore;
  const tokens = deps.tokens ?? new BotPackageTokens();
  const pickOpen = deps.pickOpen ?? (async (win) => {
    const harness = harnessPath('WMUX_TEST_BOT_FILE');
    if (harness) return harness;
    const opts: OpenDialogOptions = { title: 'Add a bot from a file', properties: ['openFile'], filters: [{ name: 'wmux bot', extensions: [BOT_PACKAGE_EXTENSION] }] };
    const r = win && !win.isDestroyed() ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
    return r.canceled ? null : r.filePaths[0] ?? null;
  });
  const pickSave = deps.pickSave ?? (async (win, suggested) => {
    const harness = harnessPath('WMUX_TEST_BOT_SAVE');
    if (harness) return harness;
    const opts: SaveDialogOptions = { title: 'Export the bot to a file', defaultPath: suggested, filters: [{ name: 'wmux bot', extensions: [BOT_PACKAGE_EXTENSION] }] };
    const r = win && !win.isDestroyed() ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts);
    return r.canceled ? null : r.filePath ?? null;
  });
  const offer = deps.offer ?? ((bot: BotProfile, skills: Parameters<typeof offerImportedSkills>[2], from: ImportOrigin) => {
    const emit = (payload: Parameters<Parameters<typeof offerImportedSkills>[0]['emit']>[0]): void => {
      const win = getWindow();
      if (win && !win.isDestroyed()) win.webContents.send(BOT_EVENT, payload);
    };
    return offerImportedSkills({ store: getBotSkillStore, approvals: getApprovalService, emit }, { botId: bot.id, workspaceId: bot.workspaceId }, skills, from);
  });
  const optOut = deps.optOut ?? ((botId: string): boolean => {
    const lib = getConnectorStore();
    if (!lib) return true; // no library yet: nothing is shared to get
    return lib.list().filter((c) => c.scope.kind === 'all').every((c) => lib.setOffForBot(c.id, botId, true).ok);
  });
  // The bots another app keeps, as last listed for each window: Pick takes
  // only a key from this list; nothing the renderer sends is a path.
  const found = new Map<number, { bots: FoundBot[]; token: string; expiresAt: number }>();
  const findDeps = deps.findDeps ?? ((): FindDeps => ({ home: homeDir(), env: process.env }));
  type Ev = { sender?: { id?: number } | unknown; senderFrame?: unknown };
  const senderId = (e: Ev): number => (e.sender && typeof (e.sender as { id?: unknown }).id === 'number' ? (e.sender as { id: number }).id : -1);

  return {
    exportPreview: async (e: Ev, req: unknown): Promise<BotExportPreviewResult> => {
      if (!isMainWindowSender(e, getWindow())) return NOT_OPERATOR;
      const built = gather((req as { botId?: unknown } | null)?.botId, storeOf());
      if (!built) return { ok: false, code: 'not_found', message: 'That bot no longer exists.' };
      return { ok: true, preview: built.preview };
    },
    exportBot: async (e: Ev, req: unknown): Promise<BotExportResult> => {
      if (!isMainWindowSender(e, getWindow())) return NOT_OPERATOR;
      const built = gather((req as { botId?: unknown } | null)?.botId, storeOf());
      if (!built) return { ok: false, code: 'invalid', message: 'That bot no longer exists.' };
      if (!built.ok) return { ok: false, code: 'refused', message: built.preview.refusal ?? 'This bot cannot be exported.' };
      const target = await pickSave(getWindow(), botPackageFileName(built.doc.bot.name));
      if (!target) return { ok: false, code: 'cancelled', message: 'Not exported.' };
      const text = `${JSON.stringify(built.doc, null, 2)}\n`;
      // Read back as an importer would, before it is written.
      if (!readBotPackage(text, path.basename(target), skillFitsCard).ok) return { ok: false, code: 'invalid', message: 'The file would not read back as a bot; nothing was written.' };
      const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
      try {
        assertNotLiveWmuxPath(target);
        fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        fs.renameSync(tmp, target);
      } catch {
        try { fs.rmSync(tmp, { force: true }); } catch { /* the write already failed */ }
        return { ok: false, code: 'write_failed', message: 'The file could not be written.' };
      }
      return { ok: true, fileName: path.basename(target) };
    },
    importPick: async (e: Ev): Promise<BotImportPickResult> => {
      if (!isMainWindowSender(e, getWindow())) return NOT_OPERATOR;
      const file = await pickOpen(getWindow());
      if (!file) return { ok: false, code: 'cancelled', message: 'No file picked.' };
      const read = readBotFile(file);
      if (!read.ok) return { ok: false, code: 'invalid', message: read.message };
      // The name the cards and the preview show: safe characters only.
      const fileName = path.basename(file).normalize('NFKC').replace(/[^\p{L}\p{N} ._-]+/gu, '').trim().slice(0, 80) || 'bot file';
      const parsed = readBotPackage(read.text, fileName, skillFitsCard);
      if (!parsed.ok) return { ok: false, code: parsed.code, message: parsed.message };
      return { ok: true, token: tokens.hold(parsed.doc, fileName, senderId(e)), preview: parsed.preview };
    },
    importBot: async (e: Ev, req: unknown): Promise<BotImportResult> => {
      if (!isMainWindowSender(e, getWindow())) return NOT_OPERATOR;
      const r = req && typeof req === 'object' && !Array.isArray(req) ? (req as Record<string, unknown>) : {};
      // Taken before anything awaits: a second Add finds nothing.
      const held = tokens.take(r.token, senderId(e));
      if (!held) return { ok: false, code: 'expired', message: 'Pick it again: this preview has expired.' };
      const store = storeOf();
      return addBotFromPackage(store, held.doc, r.workspaceId, (bot, skills) => offer(bot, skills, held.importedFrom ? { app: held.importedFrom.app } : { file: held.fileName }), optOut, (botId) => {
        try { store?.remove(botId); } catch (err) { console.warn(`[factory] the bot added from a file (${botId}) could not be taken back: ${String(err)}`); }
      }, held.importedFrom);
    },
    importAppsList: async (e: Ev): Promise<BotImportAppsListResult> => {
      if (!isMainWindowSender(e, getWindow())) return NOT_OPERATOR;
      const store = storeOf();
      const r = findImportableBots(findDeps(), store?.list() ?? []);
      const token = randomUUID();
      const sid = senderId(e);
      for (const [k, v] of found) if (v.expiresAt <= Date.now()) found.delete(k);
      // A closed window's list goes with it.
      if (!found.has(sid)) {
        const sender = e.sender as { once?: (ev: 'destroyed', fn: () => void) => void } | undefined;
        sender?.once?.('destroyed', () => found.delete(sid));
      }
      found.set(sid, { bots: r.bots, token, expiresAt: Date.now() + BOT_PACKAGE_LIMITS.TOKEN_TTL_MS });
      return { ok: true, token, entries: r.bots.map(entryOf), looked: r.looked };
    },
    importAppsPick: async (e: Ev, req: unknown): Promise<BotImportPickResult> => {
      if (!isMainWindowSender(e, getWindow())) return NOT_OPERATOR;
      const r = req && typeof req === 'object' && !Array.isArray(req) ? (req as Record<string, unknown>) : {};
      const held = found.get(senderId(e));
      if (held && held.expiresAt <= Date.now()) found.delete(senderId(e));
      if (!held || held.token !== r.token || held.expiresAt <= Date.now()) return { ok: false, code: 'expired', message: 'This list has expired.' };
      const listed = held.bots.find((b) => b.key === r.key);
      if (!listed) return { ok: false, code: 'invalid', message: 'That bot is not in the list.' };
      // Marked again now: a bot may have started using this profile since.
      const bot = markFound(findDeps(), listed, storeOf()?.list() ?? []);
      if (bot.usedBy) return { ok: false, code: 'refused', message: `${bot.usedBy.name} already runs on this Hermes profile.` };
      const read = readAppBot(bot, skillFitsCard);
      if (!read.ok) return { ok: false, code: read.code, message: read.message };
      return { ok: true, token: tokens.hold(read.doc, `${BOT_IMPORT_APP_NAMES[bot.app]} on this computer`, senderId(e), { app: bot.app, key: bot.key }), preview: read.preview };
    },
  };
}
