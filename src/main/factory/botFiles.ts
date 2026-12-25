// ─── A bot's file tools in its work folder: main's decision ────────────────
//
// Read, Grep, Glob, Write and Edit in the bot's work folder
// (botWorkFolder.ts). They are claude's own tools, not commands: no OS
// sandbox is needed, so a bot holds them on Windows too. Main decides every
// call (ClaudeSdkAdapter: the PreToolUse hook, canUseTool again):
//   - the path: claude makes a relative one absolute under the session's
//     cwd, the bot's hidden folder; main reads it as the same path in the
//     work folder, and hands the tool the absolute one;
//   - a write: only in a wake of the owner's own or a routine's
//     (runningWakeWrites), and never where a signed-in task's data may be. A conversation that has
//     taken in outside text, and every routine, writes new files, and changes files the bot made
//     that nobody changed since; none that a double click runs or an agent
//     loads. The record (botFileRecords.ts) is on disk before the write is
//     allowed, and so is a copy of an owner's file it changes
//     (botFileCopies.ts);
//   - a read of a file recorded with outside text, or a search of a folder
//     holding one: the conversation's mark is on disk before it is allowed.
//
// Commands follow the same rule on reads: `commandReads` says what a line
// would take in.

import fs from 'node:fs';
import path from 'node:path';
import { parseCommandLine, type Pipeline, type SimpleCommand } from './botCommandFloor';
import type { BotExecDecision } from './botExec';
import { keepOwnersVersion } from './botFileCopies';
import type { BotFileRecords, WriteEnd } from './botFileRecords';
import { checkBotFolderPath, type BotFolderCheck, type BotFolderDeps } from './botFolderPath';
import { evaluateBotRepoRead } from './botRepoRead';
import { conversationNoted, foldersOfWords, conversationMaybeSignedIn, markConversationSaved, noteMarkRefusal, signedInRefusal, noteConversationSaved } from './conversationMarks';
import { runningRoutineWake, runningWakeWrites, type WakeWrites } from './wakeTaint';
import { keepBeforeCommand } from './botCommandChanges';

export const BOT_FILE_TOOLS: readonly string[] = ['Read', 'Grep', 'Glob', 'Write', 'Edit'];

/** Names a double click runs or opens as a program or a page (Windows,
 *  macOS, Linux). */
const RUNS_ON_OPEN = new Set(('lnk url pif scf bat cmd com exe scr msi msp msix appx appinstaller appref-ms application gadget hta cpl reg inf jar jnlp chm hlp iso img vhd vhdx '
  + 'ps1 psm1 psd1 ps1xml vb vbs vbe js jse mjs cjs ws wsf wsh wsc sct msc py pyw pyc rb pl php sh bash zsh fish csh ksh '
  + 'html htm xhtml xht shtml mht mhtml svg xml xsl xslt pdf-html docm dotm xlsm xltm xlam xll pptm potm ppam ppsm iqy slk settingcontent-ms library-ms search-ms theme '
  + 'command tool terminal term app pkg mpkg dmg scpt scptd applescript workflow action shortcut webloc inetloc fileloc mobileconfig prefpane osax plist savers saver qlgenerator '
  + 'desktop run appimage deb rpm flatpakref snap service').split(' '));

/** Whether a path, or a folder on it, is one a double click runs. */
export function runsOnOpen(rel: string): boolean {
  return rel.split(/[\\/]+/).some((s) => {
    const name = s.replace(/[. ]+$/, '').toLowerCase();
    const dot = name.lastIndexOf('.');
    return (dot >= 0 && RUNS_ON_OPEN.has(name.slice(dot + 1))) || name === 'autorun.inf' || name === 'desktop.ini';
  });
}

/** The longest path below the work folder, and the most names on it, that a
 *  conversation with outside text gives a new file: `ls` and Glob show names,
 *  and mark nothing. */
export const OUTSIDE_NAME_LIMITS = Object.freeze({ PATH: 80, NAMES: 2 });

/** Files an agent loads as its own instructions or settings, besides every
 *  name that starts with a dot. */
const AGENT_LOADS: ReadonlySet<string> = new Set(['claude.md', 'claude.local.md', 'agents.md', 'agents.override.md', 'agent.md', 'gemini.md', 'qwen.md', 'copilot-instructions.md', 'skill.md', 'memory.md']);

/** Why a conversation with outside text makes no file of this name, or null. */
export function outsideNameRefusal(rel: string, isNew: boolean): string | null {
  if (runsOnOpen(rel)) return 'it writes no file that a double click runs or opens as a page; save it as text or Markdown';
  const names = rel.split(/[\\/]+/);
  if (names.some((n) => n.startsWith('.') || AGENT_LOADS.has(n.toLowerCase()))) return 'it writes no file that an agent loads as instructions or settings; use another name';
  if (isNew && (rel.length > OUTSIDE_NAME_LIMITS.PATH || names.length > OUTSIDE_NAME_LIMITS.NAMES)) return `its new files have short names: at most ${OUTSIDE_NAME_LIMITS.PATH} characters, in the folder itself or one folder below`;
  return null;
}

export interface BotFilesContext {
  botId: string;
  /** wmux's data folder (the copies of the owner's files). */
  wmuxDir: string;
  /** The work folder, as a real path. */
  folder: string;
  /** The session's cwd (the bot's hidden folder). */
  hidden: string;
  records: BotFileRecords;
  /** Default: wakeTaint.ts runningWakeWrites. */
  writes?: (botId: string) => WakeWrites | null;
  /** Default: conversationMarks.ts, the outside-text mark, on disk. */
  mark?: (botId: string) => Promise<void>;
  /** Default: conversationMarks.ts noteConversationSaved. */
  note?: typeof noteConversationSaved;
  fs?: BotFolderDeps;
}

export type BotFilesDecision =
  /** `ended`: to be called once the tool ended. */
  | { ok: true; input: Record<string, unknown>; ended?: (how: WriteEnd) => void }
  | { ok: false; reason: string };

const MARK_FAILED = 'the mark this puts on the conversation could not be saved, so it does not run; try again';

function below(root: string, p: string): string | null {
  const rel = path.relative(root, p);
  return rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel) ? null : rel;
}

/** `folder` itself, or a path below it, by text. */
export function isInFolder(folder: string, p: string): boolean {
  return below(folder, p) !== null;
}

/** A path as the bot means it: relative, or under the hidden cwd, is one in
 *  the work folder. */
export function workPath(requested: unknown, ctx: Pick<BotFilesContext, 'folder' | 'hidden'>): unknown {
  if (typeof requested !== 'string' || !requested) return requested;
  if (!path.isAbsolute(requested)) return requested;
  for (const hidden of new Set([ctx.hidden, realOr(ctx.hidden)])) {
    const rel = below(hidden, requested);
    if (rel !== null) return path.join(ctx.folder, rel);
  }
  return requested;
}

function realOr(p: string): string {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return p;
  }
}

async function mark(ctx: BotFilesContext): Promise<boolean> {
  try {
    await (ctx.mark ?? ((id: string) => markConversationSaved(id, 'tainted')))(ctx.botId);
    return true;
  } catch {
    return false;
  }
}

/** Reading these brings words of the connected folders they were written from
 *  (botFileRecords.ts foldersIn): noted, on disk, before they are read. */
async function noteFrom(ctx: BotFilesContext, paths: readonly string[]): Promise<boolean> {
  const from = paths.map((p) => ctx.records.foldersIn(ctx.botId, ctx.folder, p)).filter((f): f is string[] => f !== null);
  if (from.length === 0) return true;
  try {
    await (ctx.note ?? noteConversationSaved)(ctx.botId, ['connectedRead'], [...new Set(from.flat())]);
    return true;
  } catch {
    return false;
  }
}

/** One of a bot's old files, written in its hidden folder before it had a
 *  work folder: read there, as before. */
function oldFile(requested: unknown, ctx: BotFilesContext): BotFolderCheck | null {
  if (typeof requested !== 'string' || !requested) return null;
  const at = checkBotFolderPath(requested, ctx.hidden, ctx.fs, { hidden: true });
  return at.ok && fs.existsSync(at.real) ? at : null;
}

/** What a bot with a work folder is told. */
export function botFilesPrompt(folder: string, again: boolean): string {
  return `Files: your work folder is ${folder}${again ? ' (it had been removed, and is empty now)' : ''}. Read, Grep and Glob work there. In a turn the owner started (their message or the run button) you also write there with Write and Edit; always give the whole path. Move, rename and sort with folder_move, which also puts files into the Trash. In a routine you may save new files there and change your own. `
    + 'Put what you make for the owner there, tell them its name, and hand a file over with room_post when they want it in the chat. '
    + 'Files the owner put there are theirs: change one only when they ask. '
    + 'Once this conversation has taken in outside text (a web search, say), you may still save new files there and change your own, but none that runs or opens as a page (save text, Markdown or CSV), with a short name, in the folder itself or one folder below, and a conversation that later reads such a file has taken in that text too: then it runs no commands. '
    + 'With data from a signed-in task in the conversation you write no files.';
}

/** Whether `real` is the folder that holds the bots' work folders, is inside
 *  it, or holds it: a repository read never goes there. */
export function touchesWorkFolders(real: string, workRoot: string): boolean {
  if (!fs.existsSync(workRoot)) return false;
  const root = realOr(workRoot);
  return below(root, real) !== null || below(real, root) !== null;
}

/** Whether the work folder is still the one the turn began with: a link in
 *  its place leads to somebody else's files. */
export function folderInPlace(ctx: Pick<BotFilesContext, 'folder'>): boolean {
  try {
    return fs.realpathSync.native(ctx.folder) === ctx.folder;
  } catch {
    return false;
  }
}

export const FOLDER_MOVED = 'the work folder was removed or replaced; it is looked at again in your next turn';

/** The whole content an Edit leaves, as far as main can tell. */
function editedContent(abs: string, input: Record<string, unknown>): string | undefined {
  const { old_string: from, new_string: to } = input;
  if (typeof from !== 'string' || typeof to !== 'string' || !from) return undefined;
  const text = fs.readFileSync(abs, 'utf8');
  return input.replace_all === true ? text.split(from).join(to) : text.replace(from, () => to);
}

/** Whether the narrower rules hold: new files, and ones the bot made. */
export const strict = (w: WakeWrites): boolean => w.outside || w.routine === true;

const narrower = (w: WakeWrites): string => (w.outside ? 'this conversation has taken in outside text' : 'this is a routine, with nobody watching');

/** What a routine may write: each time it runs, and in all (what the bot made
 *  and is still in its folder). */
export const ROUTINE_WRITE_LIMITS = Object.freeze({ FILES: 20, BYTES: 5 * 1024 * 1024, TOTAL: 1024 * 1024 * 1024 });
const routineWrites = new Map<string, { files: number; bytes: number }>();

/** Count one write of a routine's wake; why it is one too many, or null.
 *  `replaced`: the size of the bot's own file it writes over. */
export function overWakeLimit(ctx: Pick<BotFilesContext, 'botId' | 'folder' | 'records'>, w: WakeWrites, bytes: number, replaced = 0): string | null {
  if (!w.routine) return null;
  const mb = 1024 * 1024;
  const had = routineWrites.get(w.wake) ?? { files: 0, bytes: 0 };
  const now = { files: had.files + 1, bytes: had.bytes + bytes };
  if (now.files > ROUTINE_WRITE_LIMITS.FILES || now.bytes > ROUTINE_WRITE_LIMITS.BYTES) return `a routine writes at most ${ROUTINE_WRITE_LIMITS.FILES} files and ${ROUTINE_WRITE_LIMITS.BYTES / mb} MB each time it runs`;
  const more = bytes - replaced;
  if (more > 0 && ctx.records.madeBytes(ctx.botId, ctx.folder, ROUTINE_WRITE_LIMITS.TOTAL - more) + more > ROUTINE_WRITE_LIMITS.TOTAL) return `the files this bot made fill ${ROUTINE_WRITE_LIMITS.TOTAL / mb / 1024} GB, the most its routines may; the owner can remove some`;
  routineWrites.delete(w.wake);
  routineWrites.set(w.wake, now);
  for (const id of routineWrites.keys()) {
    if (routineWrites.size <= 200) break;
    routineWrites.delete(id);
  }
  return null;
}

let routineNotice: ((botId: string, wakeId: string, reason: string) => void) | null = null;

/** Where a routine's refused write is said to the owner (workFolder.rpc.ts); it
 *  shows one line per wake. */
export function setRoutineWriteNotice(fn: typeof routineNotice): void {
  routineNotice = fn;
}

/** A write that was refused in a routine's wake is said to the owner too:
 *  nobody watches it, and a daily note that stopped would go unseen. */
export function sayRoutineRefusal(botId: string, reason: string): void {
  const wake = runningRoutineWake(botId);
  if (wake === null) return;
  try {
    routineNotice?.(botId, wake, reason);
  } catch {
    /* the bot is told */
  }
}

/** Refused by the outside text the conversation holds: a new one may do it
 *  (freshRun.ts). A routine's rules are the same in any. */
export function noteOutside(botId: string, w: WakeWrites): void {
  if (w.outside && !w.routine) noteMarkRefusal(botId, 'tainted');
}

/** How the running wake may write, or why not. `note`: a new conversation
 *  may do what is asked, so a refusal by this one's marks offers it. */
export function wakeWrites(ctx: Pick<BotFilesContext, 'botId' | 'writes'>, note = false): { ok: true; may: WakeWrites } | { ok: false; reason: string } {
  let may: WakeWrites | null = null;
  try {
    may = (ctx.writes ?? runningWakeWrites)(ctx.botId);
  } catch {
    may = null;
  }
  if (may) return { ok: true, may };
  return { ok: false, reason: conversationMaybeSignedIn(ctx.botId) ? signedInRefusal('write files', ctx.botId, note) : 'files are written only in a turn the owner started (their message or the run button), or in a routine' };
}

export async function decideBotFileTool(toolName: string, input: Record<string, unknown>, ctx: BotFilesContext): Promise<BotFilesDecision> {
  const d = await decide(toolName, input, ctx);
  if (!d.ok && (toolName === 'Write' || toolName === 'Edit')) sayRoutineRefusal(ctx.botId, d.reason);
  return d;
}

async function decide(toolName: string, input: Record<string, unknown>, ctx: BotFilesContext): Promise<BotFilesDecision> {
  if (!folderInPlace(ctx)) return { ok: false, reason: FOLDER_MOVED };
  if (toolName === 'Grep' || toolName === 'Glob') {
    const given = input.path === undefined ? ctx.folder : workPath(input.path, ctx);
    const at = checkBotFolderPath(given, ctx.folder, ctx.fs, { directory: true });
    if (!at.ok) return { ok: false, reason: `${String(input.path)}: ${at.reason}` };
    const r = evaluateBotRepoRead(toolName, { ...input, path: at.real }, ctx.folder);
    if (!r.ok) return r;
    if (toolName === 'Grep' && ((marksAt(at.real, ctx) && !(await mark(ctx))) || !(await noteFrom(ctx, [at.real])))) return { ok: false, reason: MARK_FAILED };
    return r;
  }
  const at = checkBotFolderPath(workPath(input.file_path, ctx), ctx.folder, ctx.fs);
  if (toolName === 'Read') {
    if (!at.ok || !fs.existsSync(at.real)) {
      const old = oldFile(input.file_path, ctx);
      if (old?.ok) return { ok: true, input: { ...input, file_path: old.real } };
    }
    if (!at.ok) return { ok: false, reason: `${String(input.file_path)}: ${at.reason}` };
    if (fs.existsSync(at.real) && ((marksAt(at.real, ctx) && !(await mark(ctx))) || !(await noteFrom(ctx, [at.real])))) return { ok: false, reason: MARK_FAILED };
    return { ok: true, input: { ...input, file_path: at.real } };
  }
  if (toolName !== 'Write' && toolName !== 'Edit') return { ok: false, reason: `${toolName} is not a file tool` };
  const w = wakeWrites(ctx, at.ok);
  if (!w.ok) return w;
  const { may } = w;
  const refuse = (reason: string): BotFilesDecision => ({ ok: false, reason });
  if (!at.ok) return { ok: false, reason: `${String(input.file_path)}: ${at.reason}` };
  const rel = below(ctx.folder, at.real) as string;
  const content = toolName === 'Write' ? input.content : undefined;
  if (toolName === 'Write' && typeof content !== 'string') return refuse('Write needs its content');
  const there = fs.existsSync(at.real);
  if (toolName === 'Edit' && !there) return refuse(`${rel}: there is no such file in your work folder; to change a file from before you had it, Read it and save it with Write as a new file`);
  if (strict(may)) {
    const why = outsideNameRefusal(rel, !there);
    if (why) {
      noteOutside(ctx.botId, may);
      return refuse(`${rel}: ${narrower(may)}, so ${why}`);
    }
    if (there && !ctx.records.ownUnchanged(ctx.botId, rel, at.real)) {
      noteOutside(ctx.botId, may);
      return refuse(`${rel}: ${narrower(may)}, so it changes only files you made that nobody changed since; write a new file instead`);
    }
  }
  // Not as the bot left it: the owner's own version, kept before it changes.
  if (there && !ctx.records.leftSo(ctx.botId, rel, at.real)) {
    // What it holds of outside text is known by content from now on: the
    // copy may come back when its path says nothing any more.
    if (!ctx.records.remember(ctx.botId, ctx.folder, at.real)) return refuse(`${rel} is not changed: wmux could not record what it holds; try again`);
    const failed = keepOwnersVersion(ctx.wmuxDir, ctx.botId, rel, at.real);
    if (failed) return refuse(`${rel} is not changed: ${failed}`);
  }
  let after = typeof content === 'string' ? content : undefined;
  if (toolName === 'Edit') {
    try {
      after = editedContent(at.real, input);
    } catch {
      return refuse(`${rel}: it could not be read`);
    }
  }
  const over = overWakeLimit(ctx, may, Buffer.byteLength(after ?? ''), there && ctx.records.get(ctx.botId, rel)?.made ? fs.statSync(at.real).size : 0);
  if (over) return refuse(over);
  const kept = toolName === 'Edit' ? ctx.records.foldersIn(ctx.botId, ctx.folder, at.real) : null;
  const mine = foldersOfWords(ctx.botId);
  const call = ctx.records.writing(ctx.botId, rel, at.real, {
    folders: kept || mine ? [...(kept ?? []), ...(mine ?? [])] : null,
    // What an Edit leaves in place may be outside text that came by a copy.
    outside: may.outside || (toolName === 'Edit' && marksAt(at.real, ctx)),
    ...(after !== undefined ? { content: after } : {}),
    clean: !may.outside && toolName === 'Write',
  });
  if (!call) return refuse('wmux could not record the file, so it is not written; try again');
  return { ok: true, input: { ...input, file_path: at.real }, ended: (how) => ctx.records.ended(ctx.botId, rel, at.real, call, how) };
}

function marksAt(real: string, ctx: Pick<BotFilesContext, 'botId' | 'folder' | 'records'>): boolean {
  try {
    if (fs.statSync(real).isDirectory()) return ctx.records.folderMarks(ctx.botId, ctx.folder, real);
  } catch {
    return true;
  }
  return ctx.records.fileMarks(ctx.botId, ctx.folder, path.relative(ctx.folder, real), real);
}

// ── Commands ───────────────────────────────────────────────────────────────

/** Commands that print or change names, never what a file holds. Everything
 *  else counts as reading what it names. */
const READS_NO_CONTENT: ReadonlySet<string> = new Set(['ls', 'pwd', 'echo', 'which', 'df', 'stat', 'basename', 'dirname', 'realpath', 'mkdir', 'rmdir', 'touch', 'rm', 'mv', 'cp']);
/** Commands that read a folder without being given one. */
const READS_FOLDER: ReadonlySet<string> = new Set(['rg', 'git']);

function readsContent(c: SimpleCommand): boolean {
  const name = c.argv[0] ?? '';
  // find prints names, but for a list of names it is given in a file.
  if (name === 'find') return c.argv.some((a) => a.startsWith('-files0'));
  return !READS_NO_CONTENT.has(name);
}

/** Every path a word may name: itself, an option's attached value. */
function namedIn(word: string): string[] {
  const out = [word];
  const eq = word.indexOf('=');
  if (eq >= 0) out.push(word.slice(eq + 1));
  if (/^-[^-]/.test(word)) for (let k = 2; k < word.length; k += 1) out.push(word.slice(k));
  return out.filter(Boolean);
}

function readsWholeFolder(c: SimpleCommand): boolean {
  const name = c.argv[0] ?? '';
  if (READS_FOLDER.has(name)) return true;
  return c.argv.slice(1).some((a) => a.includes('files0') || (/grep$/.test(name) && (/^-[^-]*[rRd]/.test(a) || /^--(d|r)/.test(a))));
}

/** Whether running this line may bring outside text from the work folder
 *  into the conversation. A file one of its
 *  commands moves or copies counts as read when another reads. */
function lineReads(pipelines: readonly Pipeline[], ctx: BotFilesContext): boolean {
  const commands = pipelines.flat();
  if (!commands.some(readsContent)) return false;
  for (const c of commands) {
    const moves = c.argv[0] === 'mv' || c.argv[0] === 'cp';
    if (!readsContent(c) && !moves) continue;
    if (!moves && readsWholeFolder(c) && wholeMarks(ctx)) return true;
    if (namesMarked(c, ctx)) return true;
  }
  return false;
}

/** What a command names, in any of its words or as its input. */
function named(c: SimpleCommand, ctx: BotFilesContext): string[] {
  const out: string[] = [];
  for (const word of [...c.argv.slice(1), ...c.redirects.filter((r) => r.op === '<').map((r) => r.target)].flatMap(namedIn)) {
    // `..` and a link lead elsewhere than the words say.
    if (word.split(/[\\/]+/).includes('..')) {
      out.push(ctx.folder);
      continue;
    }
    const abs = path.resolve(ctx.folder, word);
    let real: string;
    try {
      real = fs.realpathSync.native(abs);
    } catch {
      continue;
    }
    out.push(real, ...(real !== abs && below(ctx.folder, abs) !== null ? [abs] : []));
  }
  return out;
}

/** Whether one of them is a file or a folder with outside text. */
const namesMarked = (c: SimpleCommand, ctx: BotFilesContext): boolean => named(c, ctx).some((p) => marksAt(p, ctx));

/** What running this line reads of the work folder, as lineReads has it. */
function readBy(commands: readonly SimpleCommand[], ctx: BotFilesContext): string[] {
  if (!commands.some(readsContent)) return [];
  return commands.flatMap((c) => {
    const moves = c.argv[0] === 'mv' || c.argv[0] === 'cp';
    if (!readsContent(c) && !moves) return [];
    return !moves && readsWholeFolder(c) ? [ctx.folder] : named(c, ctx);
  });
}

function wholeMarks(ctx: BotFilesContext): boolean {
  return ctx.records.folderMarks(ctx.botId, ctx.folder, ctx.folder);
}

/** Whether the redirect sends output to a file. */
export function toFile(r: SimpleCommand['redirects'][number]): boolean {
  return r.op !== '<' && r.op !== '<&' && r.target !== '/dev/null' && !(r.op === '>&' && /^(\d|-)$/.test(r.target));
}

/**
 * The last step for an allowed Bash line, after any review: what it may write,
 * and what it would take in. Where a signed-in task's data may be in the
 * conversation, only built-in read-only commands run, and none of their output
 * goes to a file: it would hold that data with no record. A line that brings
 * in outside text runs under the same rule, and once the conversation's mark
 * is on disk. A line that moves or copies such a file writes no other: the
 * two may be one file. A program the owner allowed reads what it likes, so it
 * counts as reading any such file in the folder: it runs once the mark is on
 * disk. It may also write that text into a file nobody records; accepted,
 * since a signed-in task's data is never in the folder. The same of what the
 * bot read in a connected folder and gave that program.
 */
export async function settleBotCommand(d: BotExecDecision, raw: unknown, ctx: BotFilesContext): Promise<BotExecDecision> {
  if (!d.ok) return d;
  const refuse = (reason: string): BotExecDecision => ({ ok: false, layer: 'outside', reason, command: d.command });
  if (!folderInPlace(ctx)) return refuse(FOLDER_MOVED);
  const parsed = parseCommandLine(raw);
  if (!parsed.ok) return refuse('the command could not be read');
  const commands = parsed.pipelines.flat();
  const outputs = commands.flatMap((c) => c.redirects.filter(toFile));
  if (conversationMaybeSignedIn(ctx.botId) && (d.layer !== 'allowlist' || outputs.length > 0)) {
    return refuse(signedInRefusal('run a command that may write a file', ctx.botId));
  }
  // A program the owner allowed may read any file of the folder, as below.
  if (!(await noteFrom(ctx, d.layer === 'rule' ? [ctx.folder] : readBy(commands, ctx)))) return refuse(MARK_FAILED);
  if (outputs.length > 0 && conversationNoted(ctx.botId, 'connectedRead')) {
    return refuse('this conversation has read in a folder the owner connected, and wmux keeps where a file\'s words come from only for Write and Edit; save it with Write');
  }
  if (d.layer === 'rule') return !wholeMarks(ctx) || (await mark(ctx)) ? d : refuse(MARK_FAILED);
  if (outputs.length > 0 && commands.some((c) => (c.argv[0] === 'mv' || c.argv[0] === 'cp') && namesMarked(c, ctx))) {
    return refuse('it moves or copies a file with outside text, so the same line writes no file; do that on its own');
  }
  if (lineReads(parsed.pipelines, ctx)) {
    if (d.layer !== 'allowlist') return refuse('it reads a file with outside text; only the built-in read-only commands do that, alone on their line. Use Read');
    if (outputs.length > 0) return refuse('it reads a file with outside text, so its output does not go to a file; use Read, then Write');
    if (!(await mark(ctx))) return refuse(MARK_FAILED);
  }
  for (const r of outputs) {
    // Text added to such a file leaves it one, with a content nobody knows.
    if (!r.op.includes('>>')) continue;
    const at = checkBotFolderPath(r.target, ctx.folder, ctx.fs);
    if (!at.ok) return refuse(`output to ${r.target}: ${at.reason}`);
    if (fs.existsSync(at.real) && marksAt(at.real, ctx)) return refuse(`${r.target} holds outside text, so a command does not add to it; save what you have as a new file`);
  }
  const lost = keepBeforeCommand(commands, ctx);
  if (lost) return refuse(lost);
  for (const c of commands) {
    if (c.argv[0] !== 'mv' && c.argv[0] !== 'cp') continue;
    for (const word of c.argv.slice(1)) {
      const abs = path.resolve(ctx.folder, word);
      if (fs.existsSync(abs) && !ctx.records.remember(ctx.botId, ctx.folder, abs)) return refuse('wmux could not look at what it moves or copies, so it does not run');
    }
  }
  return d;
}
