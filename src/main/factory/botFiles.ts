// ─── A bot's file tools in its work folder: main's decision ────────────────
//
// Read, Grep, Glob, Write and Edit in the bot's work folder
// (botWorkFolder.ts). They are claude's own tools, not commands: no OS
// sandbox is needed, so a bot holds them on Windows too. Main decides every
// call (ClaudeSdkAdapter: the PreToolUse hook, canUseTool again):
//   - the path: claude makes a relative one absolute under the session's
//     cwd, the bot's hidden folder; main reads it as the same path in the
//     work folder, and hands the tool the absolute one;
//   - a write: only in a wake of the owner's own (runningWakeWrites), and
//     never where a signed-in task's data may be. A conversation that has
//     taken in outside text writes new files, and changes files it (or
//     another conversation of the bot) made that nobody changed since; none
//     that a double click runs. The record (botFileRecords.ts) is on disk
//     before the write is allowed;
//   - a read of a file recorded with outside text, or a search of a folder
//     holding one: the conversation's mark is on disk before it is allowed.
//
// Commands follow the same rule on reads: `commandReads` says what a line
// would take in.

import fs from 'node:fs';
import path from 'node:path';
import { parseCommandLine, type Pipeline, type SimpleCommand } from './botCommandFloor';
import type { BotExecDecision } from './botExec';
import type { BotFileRecords } from './botFileRecords';
import { checkBotFolderPath, type BotFolderCheck, type BotFolderDeps } from './botFolderPath';
import { evaluateBotRepoRead } from './botRepoRead';
import { conversationMaybeSignedIn, markConversationSaved, signedInRefusal } from './conversationMarks';
import { runningWakeWrites } from './wakeTaint';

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

export interface BotFilesContext {
  botId: string;
  /** The work folder, as a real path. */
  folder: string;
  /** The session's cwd (the bot's hidden folder). */
  hidden: string;
  records: BotFileRecords;
  /** Default: wakeTaint.ts runningWakeWrites. */
  writes?: (botId: string) => 'no' | 'outside' | 'clean';
  /** Default: conversationMarks.ts, the outside-text mark, on disk. */
  mark?: (botId: string) => Promise<void>;
  fs?: BotFolderDeps;
}

export type BotFilesDecision =
  /** `ended`: to be called once the tool is done, or failed. */
  | { ok: true; input: Record<string, unknown>; ended?: () => void }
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

/** One of a bot's old files, written in its hidden folder before it had a
 *  work folder: read there, as before. */
function oldFile(requested: unknown, ctx: BotFilesContext): BotFolderCheck | null {
  if (typeof requested !== 'string' || !requested) return null;
  const at = checkBotFolderPath(requested, ctx.hidden, ctx.fs, { hidden: true });
  return at.ok && fs.existsSync(at.real) ? at : null;
}

/** What a bot with a work folder is told. */
export function botFilesPrompt(folder: string, again: boolean): string {
  return `Files: your work folder is ${folder}${again ? ' (it had been removed, and is empty now)' : ''}. Read, Grep and Glob work there. In a turn the owner started (their message or the run button) you also write there with Write and Edit; always give the whole path. `
    + 'Put what you make for the owner there, tell them its name, and hand a file over with room_post when they want it in the chat. '
    + 'Files the owner put there are theirs: change one only when they ask. '
    + 'Once this conversation has taken in outside text (a web search, say), you may still save new files there and change your own, but none that runs or opens as a page (save text, Markdown or CSV), and a conversation that later reads such a file has taken in that text too: then it runs no commands. '
    + 'With data from a signed-in task in the conversation you write no files.';
}

/** Whether `real` is the folder that holds the bots' work folders, is inside
 *  it, or holds it: a repository read never goes there. */
export function touchesWorkFolders(real: string, workRoot: string): boolean {
  if (!fs.existsSync(workRoot)) return false;
  const root = realOr(workRoot);
  return below(root, real) !== null || below(real, root) !== null;
}

export async function decideBotFileTool(toolName: string, input: Record<string, unknown>, ctx: BotFilesContext): Promise<BotFilesDecision> {
  if (toolName === 'Grep' || toolName === 'Glob') {
    const given = input.path === undefined ? ctx.folder : workPath(input.path, ctx);
    const at = checkBotFolderPath(given, ctx.folder, ctx.fs, { directory: true });
    if (!at.ok) return { ok: false, reason: `${String(input.path)}: ${at.reason}` };
    const r = evaluateBotRepoRead(toolName, { ...input, path: at.real }, ctx.folder);
    if (!r.ok) return r;
    if (toolName === 'Grep' && marksAt(at.real, ctx) && !(await mark(ctx))) return { ok: false, reason: MARK_FAILED };
    return r;
  }
  const at = checkBotFolderPath(workPath(input.file_path, ctx), ctx.folder, ctx.fs);
  if (toolName === 'Read') {
    if (!at.ok || !fs.existsSync(at.real)) {
      const old = oldFile(input.file_path, ctx);
      if (old?.ok) return { ok: true, input: { ...input, file_path: old.real } };
    }
    if (!at.ok) return { ok: false, reason: `${String(input.file_path)}: ${at.reason}` };
    if (fs.existsSync(at.real) && marksAt(at.real, ctx) && !(await mark(ctx))) return { ok: false, reason: MARK_FAILED };
    return { ok: true, input: { ...input, file_path: at.real } };
  }
  if (toolName !== 'Write' && toolName !== 'Edit') return { ok: false, reason: `${toolName} is not a file tool` };
  let may: 'no' | 'outside' | 'clean' = 'no';
  try {
    may = (ctx.writes ?? runningWakeWrites)(ctx.botId);
  } catch {
    may = 'no';
  }
  if (may === 'no') return { ok: false, reason: conversationMaybeSignedIn(ctx.botId) ? signedInRefusal('write files', ctx.botId) : 'files are written only in a turn the owner started (their message or the run button)' };
  if (!at.ok) return { ok: false, reason: `${String(input.file_path)}: ${at.reason}` };
  const rel = below(ctx.folder, at.real) as string;
  const content = toolName === 'Write' ? input.content : undefined;
  if (toolName === 'Write' && typeof content !== 'string') return { ok: false, reason: 'Write needs its content' };
  if (may === 'outside') {
    if (runsOnOpen(rel)) return { ok: false, reason: `${rel}: this conversation has taken in outside text, so it writes no file that a double click runs or opens as a page; save it as text or Markdown` };
    if (fs.existsSync(at.real) && !ctx.records.unchanged(ctx.botId, rel, at.real)) {
      return { ok: false, reason: `${rel}: this conversation has taken in outside text, so it changes only files you made that nobody changed since; write a new file instead` };
    }
  }
  if (!ctx.records.writing(ctx.botId, rel, { outside: may === 'outside', ...(typeof content === 'string' ? { content } : {}) })) {
    return { ok: false, reason: 'wmux could not record the file, so it is not written; try again' };
  }
  return {
    ok: true,
    input: { ...input, file_path: at.real },
    ended: () => ctx.records.written(ctx.botId, rel, at.real, may === 'clean' && typeof content === 'string' ? { content } : undefined),
  };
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
    for (const word of [...c.argv.slice(1), ...c.redirects.filter((r) => r.op === '<').map((r) => r.target)].flatMap(namedIn)) {
      // `..` and a link lead elsewhere than the words say.
      if (word.split(/[\\/]+/).includes('..')) {
        if (wholeMarks(ctx)) return true;
        continue;
      }
      const abs = path.resolve(ctx.folder, word);
      let real: string;
      try {
        real = fs.realpathSync.native(abs);
      } catch {
        continue;
      }
      if (marksAt(real, ctx) || (real !== abs && below(ctx.folder, abs) !== null && ctx.records.fileMarks(ctx.botId, ctx.folder, path.relative(ctx.folder, abs), abs))) return true;
    }
  }
  return false;
}

function wholeMarks(ctx: BotFilesContext): boolean {
  return ctx.records.folderMarks(ctx.botId, ctx.folder, ctx.folder);
}

/**
 * The last step for an allowed Bash line: what it would take in. A line that
 * brings in outside text runs only when all of it is built-in read-only
 * commands and none of its output goes to a file (which would hold that text
 * with no record), and once the conversation's mark is on disk. A program the
 * owner allowed reads what it likes, so it counts as reading any such file in
 * the folder: it runs once the mark is on disk. It may also write that text
 * into a file nobody records; accepted, since a signed-in task's data is
 * never in the folder.
 */
export async function settleBotCommand(d: BotExecDecision, raw: unknown, ctx: BotFilesContext): Promise<BotExecDecision> {
  if (!d.ok) return d;
  const refuse = (reason: string): BotExecDecision => ({ ok: false, layer: 'outside', reason, command: d.command });
  if (d.layer === 'rule') return !wholeMarks(ctx) || (await mark(ctx)) ? d : refuse(MARK_FAILED);
  const parsed = parseCommandLine(raw);
  if (!parsed.ok) return refuse('the command could not be read');
  if (!lineReads(parsed.pipelines, ctx)) return d;
  if (d.layer !== 'allowlist') return refuse('it reads a file with outside text; only the built-in read-only commands do that, alone on their line. Use Read');
  const toFile = parsed.pipelines.flat().some((c) => c.redirects.some((r) => r.op !== '<' && r.target !== '/dev/null' && !((r.op === '>&' || r.op === '<&') && /^(\d|-)$/.test(r.target))));
  if (toFile) return refuse('it reads a file with outside text, so its output does not go to a file; use Read, then Write');
  return (await mark(ctx)) ? d : refuse(MARK_FAILED);
}
