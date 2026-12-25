// ─── Connected folders: what a bot reads of the owner's own folders ────────
//
// shared/botConnectedFolder.ts. Read, Grep and Glob only; ClaudeSdkAdapter
// asks here for every call whose path lies in one. Rules:
//   - who: a turn the owner started, or their routine (wakeTaint.ts
//     runningWakeReads), or a look around. Not a guest's, a mail's, a mention's: those can
//     answer in public;
//   - what: nothing whose name starts with a dot, nor the names a key, a
//     wallet or a password list usually has. Names cannot catch everything;
//   - where: inside the folder as the disk resolves it, and it still is the
//     folder that was connected. The bots' work folders stay out, the bot's
//     own too: that one has its own way in, which knows its files by path
//     (botFiles.ts), not by content alone;
//   - a file is the owner's, so it marks nothing, unless its content is one
//     the records hold as outside text (a bot's file the owner moved there),
//     or the owner said the folder's files count as such;
//   - a search is checked again by the files its result names, before the
//     model sees it: what is closed is left out of it, and one that cannot be
//     checked in time is withheld.
// The disk is looked at by a process of its own with a time limit
// (folderProbe.ts), never by main. A conversation's marks and notes are on
// disk before a read is allowed. Commands never get these folders
// (botExecSandbox.ts).

import os from 'node:os';
import path from 'node:path';
import type { ConnectedFolder } from '../../shared/botConnectedFolder';
import { trashesInFolders } from '../../shared/botFolderChange';
import { BOT_SWITCHED_OFF } from './botExec';
import type { BotFileRecords } from './botFileRecords';
import type { BotFilesDecision } from './botFiles';
import { botRepoReadDenyRules, globStaysInside, protectedPatternOf } from './botRepoRead';
import { markConversationSaved, noteConversationSaved } from './conversationMarks';
import { probeFolder, type FileFacts } from './folderProbe';
import { noteFolderRead } from './lookReads';
import { isWin32UnsafeName, namesWin32Stream } from './roomFiles';
import { runningWakeReads } from './wakeTaint';

/** Names closed in a connected folder on top of BOT_REPO_SECRET_PATTERNS and
 *  every name that starts with a dot. */
export const CONNECTED_CLOSED_PATTERNS: readonly string[] = [
  '*.kdbx', '*.kdb', '*.jks', '*.keystore', '*.ppk', '*.ovpn', '*.keychain', '*.keychain-db', '*.gpg', '*.asc', '*.1pux', '*.agilekeychain', '*.opvault',
  'wallet.dat', '*.wallet', '*password*.csv', '*password*.txt', '*password*.xls*', 'bitwarden_export*', 'lastpass_export*', 'login data*', 'logins.json', 'key4.db', 'cookies.sqlite',
];
const CLOSED = CONNECTED_CLOSED_PATTERNS.map((pattern) => ({ pattern, re: new RegExp(`^${pattern.split('*').map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 'i') }));

/** The closed name a path below a connected folder hits, or null. */
export function closedNameOf(rel: string): string | null {
  const base = protectedPatternOf(rel);
  if (base) return base;
  for (const s of rel.split(/[\\/]+/)) {
    if (!s || s === '.') continue;
    if (s.startsWith('.')) return 'a name that starts with a dot';
    const hit = CLOSED.find((c) => c.re.test(s.normalize('NFC')));
    if (hit) return hit.pattern;
  }
  return null;
}

/** One spelling of an absolute path where names that differ in case, or in how
 *  their letters are composed, are one file. */
const keyOf = (p: string, platform: NodeJS.Platform = process.platform): string => {
  const n = path.normalize(p).normalize('NFC');
  const cut = n.length > 1 ? n.replace(/[\\/]+$/, '') : n;
  return platform === 'linux' ? cut : cut.toLowerCase();
};

/** `p` is `root` or lies in it, by text. */
export function within(root: string, p: string): boolean {
  const [r, k] = [keyOf(root), keyOf(p)];
  return k === r || k.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
}

/** Of `roots` that hold `p`, the deepest; the first of them on a tie. */
export function deepest<T extends { root: string }>(p: string, roots: readonly T[]): T | null {
  let best: T | null = null;
  for (const r of roots) if (within(r.root, p) && (!best || keyOf(r.root).length > keyOf(best.root).length)) best = r;
  return best;
}

/** What a bot with connected folders is told. */
export function connectedPrompt(folders: readonly ConnectedFolder[], workFolder = true): string {
  const ask = workFolder ? folders.filter((f) => f.access !== 'read') : [];
  return `Connected folders: the owner lets you read in ${folders.map((f) => `"${f.path}"`).join(', ')}. Read, Grep and Glob work there with the whole path${workFolder ? ', in a turn the owner started and in their routines' : ''}. You change nothing there yourself${workFolder ? ' and commands do not reach it: what you make goes into your work folder' : ''}. `
    + (ask.length > 0 ? `${ask.length < folders.length ? `In ${ask.map((f) => `"${f.path}"`).join(', ')} you` : 'You'} may propose ${trashesInFolders(process.platform) ? 'new files, moves and files for the Trash' : 'new files and moves'} with folder_propose, in a turn that may write files; the owner approves each proposal on a card. ` : '')
    + 'Files with hidden names, keys and password lists stay closed. When a search there runs out of time the folder is too big for one search: say so, and search in a subfolder.';
}

/** The session's Read deny rules for one connected folder, which also keep the
 *  names out of Grep and Glob. `shared`: the bot's repository or work folder
 *  lies in it, where other names are closed: a deny rule has no exception, so
 *  only the names closed everywhere are in the rules, and the check of each
 *  result holds the rest. `out`: folders in it nothing is read of. */
export function connectedDenyRules(folder: string, opts: { shared: boolean; out: readonly string[] }): string[] {
  const patterns = opts.shared ? [] : ['.*', ...CONNECTED_CLOSED_PATTERNS];
  return [...botRepoReadDenyRules(folder), ...botRepoReadDenyRules(folder, process.platform, patterns), ...opts.out.flatMap((o) => botRepoReadDenyRules(o, process.platform, ['*']))];
}

export interface ConnectedContext {
  botId: string;
  records: Pick<BotFileRecords, 'markedSizes' | 'isMarked' | 'placedOutside'>;
  /** The bot's folders now, as the profile has them. */
  now: () => readonly ConnectedFolder[];
  /** What holds the bots' work folders (never read here). */
  closed: () => readonly string[];
  enabled: () => boolean;
  /** Tests. */
  probe?: typeof probeFolder;
  reads?: (botId: string) => { wake: string } | null;
  mark?: (botId: string) => Promise<void>;
  note?: typeof noteConversationSaved;
}

type No = Extract<BotFilesDecision, { ok: false }>;
const no = (reason: string): No => ({ ok: false, reason });
const NOT_NOW = 'that folder does not answer now (its drive may be off or asleep, or the system is asking the owner); say so, and go on without it';
const NOT_SAVED = 'wmux could not save this conversation\'s state, so nothing is read there; try again later';

function pathRefusal(p: string, folder: ConnectedFolder, ctx: ConnectedContext): string | null {
  const hit = closedNameOf(path.relative(folder.path, p));
  if (hit) return `it is closed (${hit})`;
  return ctx.closed().some((c) => within(c, p)) ? 'it is in the bots\' work folders; your own is read by its own path' : null;
}

/** Whether the file behind these facts counts as outside text, by its content
 *  or by its place: what cannot be compared does. */
const marks = (f: Pick<FileFacts, 'hash' | 'real'>, records: ConnectedContext['records']): boolean => (f.hash !== undefined && (f.hash.length !== 64 || records.isMarked(f.hash))) || records.placedOutside(f.real);

/** `searchedFile`: a Grep of one file, whose result names none. */
export type ConnectedDecision = BotFilesDecision & { searchedFile?: boolean };

/** Main's decision on one Read, Grep or Glob in `folder`, the folder as the
 *  turn began with it. */
export async function decideConnectedRead(toolName: string, input: Record<string, unknown>, folder: ConnectedFolder, ctx: ConnectedContext): Promise<ConnectedDecision> {
  const given = toolName === 'Read' ? input.file_path : input.path;
  if (typeof given !== 'string' || !path.isAbsolute(given) || given.includes('\0')) return no('give the whole path');
  const names = given.split(/[\\/]+/);
  if (names.includes('..')) return no('a path with ".." is not used');
  if (process.platform === 'win32' && (namesWin32Stream(given) || given.replace(/^[A-Za-z]:/, '').split(/[\\/]+/).some((s) => s !== '' && s !== '.' && isWin32UnsafeName(s)))) return no('Windows does not take that name as it is written');
  if (toolName === 'Glob' && (typeof input.pattern !== 'string' || !globStaysInside(input.pattern))) return no('a Glob pattern must be relative to the searched folder');
  if (toolName === 'Grep' && input.glob !== undefined && (typeof input.glob !== 'string' || !input.glob.split(/[\s,]+/).filter(Boolean).every(globStaysInside))) return no('a Grep glob must be relative to the searched folder');

  let current: ConnectedFolder = folder;
  let wake: string | null = null;
  /** Asked before the look and after every wait. */
  const refusal = (): string | null => {
    try {
      if (!ctx.enabled()) return BOT_SWITCHED_OFF;
      const now = ctx.now().find((f) => f.path === folder.path);
      if (!now) return 'the owner disconnected that folder';
      current = now;
      const reads = (ctx.reads ?? runningWakeReads)(ctx.botId);
      if (!reads || (wake !== null && reads.wake !== wake)) return 'connected folders are read only in a turn the owner started (their message or the run button), or in a routine';
      wake = reads.wake;
      return null;
    } catch {
      return 'wmux could not check that folder';
    }
  };
  const first = refusal() ?? pathRefusal(given, folder, ctx);
  if (first) return no(`${given}: ${first}`);

  const sizes = ctx.records.markedSizes();
  const at = await (ctx.probe ?? probeFolder)({ op: 'look', root: folder.path, target: given, sizes: sizes ?? [] });
  if (!at.ok) return no(at.code === 'ENOENT' || at.code === 'ENOTDIR' ? `${given} is not there` : at.code === 'EACCES' || at.code === 'EPERM' ? `${given}: the system does not let wmux read it` : NOT_NOW);
  if (at.root !== folder.path) return no('that is not the folder the owner connected any more; ask them to connect it again');
  if (!within(at.root, at.real)) return no(`${given} leads outside the folder`);
  const real = pathRefusal(at.real, folder, ctx);
  if (real) return no(`${given}: ${real}`);
  if (toolName === 'Read' ? !at.file : !at.file && !at.dir) return no(`${given} is not a file`);

  const late = refusal();
  if (late) return no(late);
  // The owner may set a rule of the folder while these are saved: again then.
  for (let kept: ConnectedFolder | null = null; !kept || (current.noSearch && !kept.noSearch) || (current.outside && !kept.outside);) {
    kept = current;
    try {
      // Before the read, and on disk: a restart must not lose them.
      await (ctx.note ?? noteConversationSaved)(ctx.botId, ['connectedRead', ...(kept.noSearch ? ['noSearch' as const] : [])], [folder.path]);
      if (kept.outside || sizes === null || (at.file && toolName !== 'Glob' && marks(at, ctx.records))) await (ctx.mark ?? ((id) => markConversationSaved(id, 'tainted')))(ctx.botId);
    } catch {
      return no(NOT_SAVED);
    }
    const last = refusal();
    if (last) return no(last);
  }
  noteFolderRead(ctx.botId, folder.path);
  return { ok: true, input: { ...input, [toolName === 'Read' ? 'file_path' : 'path']: at.real }, ...(toolName === 'Grep' && at.file ? { searchedFile: true } : {}) };
}

/** A read or search by the repository's way that lies in connected folders or
 *  takes them in: what a read there leaves on the conversation, saved before it
 *  runs. Why it does not run, or null. `repo`: the bot's repository; what lies
 *  in it is named by it, not by the folder around it (ownRepo.ts). */
export async function noteCoveredFolders(at: string, ctx: Pick<ConnectedContext, 'botId' | 'now' | 'mark' | 'note'> & { records: Pick<BotFileRecords, 'placedOutside'>; repo?: string }): Promise<string | null> {
  try {
    const kept = { read: false, noSearch: false, outside: false };
    for (;;) {
      const covered = ctx.now().filter((f) => within(at, f.path) || within(f.path, at));
      const noSearch = covered.some((f) => f.noSearch);
      // Known by its place, also once the folder is disconnected.
      const outside = ctx.records.placedOutside(at, true) || covered.some((f) => f.outside);
      // The owner may connect one, or set a rule, while these are saved.
      if ((covered.length === 0 || kept.read) && (!noSearch || kept.noSearch) && (!outside || kept.outside)) {
        for (const f of covered) noteFolderRead(ctx.botId, f.path);
        return null;
      }
      if (covered.length > 0) await (ctx.note ?? noteConversationSaved)(ctx.botId, ['connectedRead', ...(noSearch ? ['noSearch' as const] : [])], covered.map((f) => (ctx.repo && within(f.path, ctx.repo) && within(ctx.repo, at) ? ctx.repo : f.path)));
      if (outside) await (ctx.mark ?? ((id) => markConversationSaved(id, 'tainted')))(ctx.botId);
      kept.read ||= covered.length > 0;
      kept.noSearch ||= noSearch;
      kept.outside ||= outside;
    }
  } catch {
    return NOT_SAVED;
  }
}

/** Longest the check of one search result takes; well under the hook's own
 *  time (ClaudeSdkAdapter), past which claude goes on with the original. */
export const GREP_CHECK_MS = 8_000;
const CANDIDATES_MAX = 20_000;
/** The longest name and path a file has: what is longer is no path. */
const NAME_MAX = 255;
const PATH_MAX = 4096;

export type GrepCheck = { ok: true; response: unknown } | { ok: false; why: string };

/** What of a Grep's or a Glob's result in `folder` goes on: the same object when all of it
 *  does, one without the files that are closed, or why none does. `searched`:
 *  what was searched, `file` when that was one file: looked at before the
 *  call, and named by no line. `names`: a Glob's, which holds no content. */
export async function checkConnectedSearch(response: unknown, folder: ConnectedFolder, searched: { path: string; file: boolean; names?: boolean }, ctx: ConnectedContext): Promise<GrepCheck> {
  const failed: GrepCheck = { ok: false, why: 'its files could not be checked in time; search in a subfolder' };
  const all: GrepCheck = { ok: true, response };
  const check = async (): Promise<GrepCheck> => {
    const r = response && typeof response === 'object' ? (response as { filenames?: unknown; content?: unknown; numLines?: unknown; numFiles?: unknown }) : null;
    if (!r) return failed;
    const lines = typeof r.content === 'string' ? r.content.split('\n') : [];
    const bare = (l: string): boolean => l.trim() === '' || l === '--';
    const listed = Array.isArray(r.filenames) ? r.filenames.filter((f): f is string => typeof f === 'string') : [];
    if (lines.every(bare) && listed.length === 0) return all;
    // A line is a path, then `:` or `-`, then more; a name may hold both. Every
    // beginning of it that lies in the folder is asked about.
    const inside = (p: string): boolean => path.isAbsolute(p) && within(folder.path, p);
    const perLine = lines.map((l) => {
      const out: string[] = [];
      if (!inside(l)) return out;
      let name = folder.path.length;
      for (let i = folder.path.length; i < Math.min(l.length, PATH_MAX); i++) {
        if (l[i] === path.sep) name = i;
        else if (i - name > NAME_MAX) break;
        if (l[i] === ':' || l[i] === '-') out.push(l.slice(0, i));
      }
      return out;
    });
    const asked = new Set([...listed.map((f) => path.resolve(searched.path, f)), ...perLine.flat()]);
    if (asked.size > CANDIDATES_MAX) return failed;
    const sizes = searched.names ? [] : ctx.records.markedSizes();
    const at = await (ctx.probe ?? probeFolder)({ op: 'files', root: folder.path, paths: [...asked], sizes: sizes ?? [] }, GREP_CHECK_MS - 2_000);
    if (!at.ok || at.root !== folder.path) return failed;
    const found = new Map(at.files.map((f) => [f.asked, f]));
    const single = searched.file && perLine.every((l) => l.length === 0) && listed.length === 0;
    if (!single && (perLine.some((l, i) => !bare(lines[i]) && !l.some((p) => found.has(p))) || listed.some((f) => !found.has(path.resolve(searched.path, f))))) return failed;
    const closed = new Set(at.files.filter((f) => !within(folder.path, f.real) || pathRefusal(f.real, folder, ctx) !== null || pathRefusal(f.asked, folder, ctx) !== null).map((f) => f.asked));
    if (sizes === null || at.files.some((f) => !closed.has(f.asked) && marks(f, ctx.records))) await (ctx.mark ?? ((id) => markConversationSaved(id, 'tainted')))(ctx.botId);
    if (closed.size === 0) return all;
    // A line two names fit goes when either is closed.
    const left = lines.filter((_, i) => !perLine[i].some((p) => closed.has(p)));
    const names = listed.filter((f) => !closed.has(path.resolve(searched.path, f)));
    return {
      ok: true,
      response: {
        ...r,
        ...(typeof r.content === 'string' ? { content: [...left, 'wmux: results in closed files were left out.'].join('\n'), ...(r.numLines === undefined ? {} : { numLines: left.length + 1 }) } : {}),
        ...(Array.isArray(r.filenames) ? { filenames: names, ...(listed.length > 0 ? { numFiles: names.length } : {}) } : {}),
      },
    };
  };
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([check(), new Promise<GrepCheck>((done) => { timer = setTimeout(() => done(failed), GREP_CHECK_MS); })]);
  } catch {
    return failed;
  } finally {
    clearTimeout(timer);
  }
}

export interface PlaceContext {
  /** Places nothing of a bot goes near (botSandboxDenyRead). */
  secrets: readonly string[];
  /** The bots' work folders' places. */
  workRoots: readonly string[];
  connected: readonly ConnectedFolder[];
  /** The bot's repository. */
  repo?: string;
  home?: string;
  platform?: NodeJS.Platform;
  env?: Readonly<Record<string, string | undefined>>;
}

/** Linux' own places, and what is people's or a drive in them (the last three
 *  where the system's part of the disk is read-only). */
const LINUX_SYSTEM = ['/etc', '/usr', '/var', '/proc', '/sys', '/boot', '/root', '/dev', '/run', '/bin', '/sbin', '/lib', '/lib32', '/lib64', '/libx32', '/opt', '/snap'];
const LINUX_OPEN = ['/run/media', '/var/home', '/var/mnt', '/var/media'];

/** Why a folder (its real path) is not connected, or null. For people. */
export function placeRefusal(real: string, ctx: PlaceContext): string | null {
  const home = ctx.home ?? os.homedir();
  const platform = ctx.platform ?? process.platform;
  const env = ctx.env ?? process.env;
  if (within(real, home)) return 'That holds your whole home folder. Pick a folder in it.';
  if (path.dirname(real) === real && platform !== 'win32') return 'That is the whole computer. Pick a folder.';
  if (['/Volumes', '/mnt', '/media', '/run/media'].includes(keyOf(real, 'linux'))) return 'That holds every drive. Pick one of them, or a folder.';
  const library = path.join(home, 'Library');
  const clouds = [path.join(library, 'Mobile Documents'), path.join(library, 'CloudStorage')];
  if (platform === 'darwin' && ((!within(home, real) && ['/System', '/Library', '/private/var'].some((s) => within(s, real))) || (within(library, real) && !clouds.some((c) => within(c, real))))) return 'That folder is the system\'s or your apps\'. Pick another one.';
  if (platform === 'linux' && !within(home, real) && LINUX_SYSTEM.some((s) => within(s, real)) && !LINUX_OPEN.some((o) => within(o, real) && keyOf(o) !== keyOf(real))) return 'That folder is the system\'s or your apps\'. Pick another one.';
  const system = platform === 'win32' ? [env.APPDATA, env.LOCALAPPDATA, env.ProgramData, env.SystemRoot, env.ProgramFiles] : [];
  if (system.some((s) => !!s && (within(s, real) || within(real, s)))) return 'That folder is the system\'s or your apps\'. Pick another one.';
  if (within(home, real) && closedNameOf(path.relative(home, real))) return 'That folder holds settings or keys. Pick another one.';
  if (ctx.secrets.some((s) => keyOf(s) !== keyOf(home) && (within(s, real) || within(real, s)))) return 'That folder holds settings or keys. Pick another one.';
  if (ctx.workRoots.some((w) => within(w, real))) return 'That is where the bots keep their own files. Pick another one.';
  if (ctx.repo && within(ctx.repo, real)) return 'That is in the bot\'s repository, which it reads already.';
  const near = ctx.connected.find((f) => within(f.path, real) || within(real, f.path));
  if (near) return keyOf(near.path) === keyOf(real) ? 'That folder is connected already.' : `${near.path} is connected already, and one of the two lies in the other.`;
  return null;
}

/** A folder that a program keeps the same elsewhere, as far as its path tells:
 *  what goes from it goes there too. */
export function looksSynced(real: string, home: string = os.homedir()): boolean {
  return [path.join(home, 'Library', 'Mobile Documents'), path.join(home, 'Library', 'CloudStorage')].some((c) => within(c, real))
    || real.split(/[\\/]+/).some((n) => /^(dropbox|onedrive|google drive|icloud ?drive|nextcloud|box|syncthing)( ?[-(].*)?$/i.test(n));
}

/** The owner's Downloads folder, whose files mostly come from elsewhere. */
export function isDownloads(real: string, home: string = os.homedir()): boolean {
  return within(path.join(home, 'Downloads'), real);
}
