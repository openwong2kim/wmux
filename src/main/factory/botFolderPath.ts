// ─── Bot folder paths — where a bot may write ──────────────────────────────
//
// A bot writes only inside its work folder (botWorkFolder.ts), never the
// repository it reads.
// Main checks every Write, Edit and output redirection before it runs:
//   - the path names no `..` segment;
//   - the path resolves (relative to the folder) lexically inside it;
//   - its nearest existing parent, symlinks followed, is inside the folder's
//     own real path;
//   - an existing final component is a regular file, not a symlink and not
//     a hard link;
//   - on Windows, no segment is a name Windows opens as another file;
//   - in the bot's hidden folder (`hidden`: its old files are still read
//     there), it is not in `research`, where research tasks worked before
//     they got a root of their own (`botResearchRoot`);
//   - no segment below the folder is a protected name (botRepoRead's list
//     plus files that configure tools or run code: `.githooks`, `.husky`,
//     `.claude`, `.vscode`, `.envrc`, `.github/workflows`, `package.json`,
//     `Makefile`).
// The OS sandbox's write grant (botExecSandbox.ts) is the backstop for
// commands; this check is the gate for the file tools, and for the operands
// of the file utilities the command reviewer judges (botCommandReviewer.ts),
// where an existing folder, the bot folder itself included, may be named
// (`directory`).

import fs from 'node:fs';
import path from 'node:path';
import { protectedPatternOf } from './botRepoRead';
import { isWin32UnsafeName, namesWin32Stream } from './roomFiles';

/** Names protected in a bot's folder on top of BOT_REPO_SECRET_PATTERNS. */
export const BOT_FOLDER_PROTECTED_NAMES: readonly string[] = [
  '.githooks',
  '.husky',
  '.claude',
  '.vscode',
  '.envrc',
  'package.json',
  'Makefile',
  'GNUmakefile',
];

/** Where a bot's research tasks work: beside the bots' own folders, never
 *  inside one, so that no file tool and no command of a bot reaches it. */
export function botResearchRoot(wmuxDir: string, botId: string): string {
  return path.join(wmuxDir, 'factory', 'research', botId);
}

/** Where they worked before: inside the bot's own folder. Tasks started there
 *  still finish, resume and are cleaned up there; the bot reads none of it
 *  (below, and botExecSandbox.ts). */
export const OLD_BOT_RESEARCH_NAME = 'research';

export function oldBotResearchRoot(wmuxDir: string, botId: string): string {
  return path.join(wmuxDir, 'factory', 'bots', botId, OLD_BOT_RESEARCH_NAME);
}

export interface BotFolderDeps {
  /** Default process.platform (Windows' own file names are refused there). */
  platform?: NodeJS.Platform;
  realpath: (p: string) => string;
  /** lstat, or null when nothing is there. */
  lstat: (p: string) => fs.Stats | null;
}

const defaultDeps: BotFolderDeps = {
  realpath: (p) => fs.realpathSync.native(p),
  lstat: (p) => {
    try {
      return fs.lstatSync(p);
    } catch {
      return null;
    }
  },
};

function inside(root: string, target: string): string | null {
  const rel = path.relative(root, target);
  if (rel === '') return '';
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
  return rel;
}

/** Why a path in the bot's hidden folder is not the bot's to read, or null:
 *  the research tasks' old place (OLD_BOT_RESEARCH_NAME), and its skills, of
 *  which some are only proposed (botSkills.ts). */
function hiddenRefusal(rel: string): string | null {
  const top = rel.split(/[\\/]+/).find((s) => s && s !== '.')?.toLowerCase();
  if (top === OLD_BOT_RESEARCH_NAME) return RESEARCH_REFUSED;
  return top === 'skills' ? 'your skills are read with skill_read' : null;
}

const RESEARCH_REFUSED = 'it is a research task\'s folder; read the result in its task, and hand its files over by path in room_post';

/** The protected name a path below the folder hits, or null. */
export function botFolderProtectedName(rel: string): string | null {
  const segments = rel.split(/[\\/]+/).filter((s) => s && s !== '.');
  const repo = protectedPatternOf(rel);
  if (repo) return repo;
  for (let k = 0; k < segments.length; k++) {
    const s = segments[k].toLowerCase();
    const hit = BOT_FOLDER_PROTECTED_NAMES.find((p) => p.toLowerCase() === s);
    if (hit) return hit;
    if (s === '.github' && segments[k + 1]?.toLowerCase() === 'workflows') return '.github/workflows';
  }
  return null;
}

export type BotFolderCheck = { ok: true; real: string } | { ok: false; reason: string };

/**
 * Whether `requested` (absolute, or relative to `botDir`) may be written by
 * the bot. Allowed paths come back as the real path to write (the nearest
 * existing parent resolved, the rest appended). Fails closed: an unreadable
 * folder or an unexpected error is a refusal. With `directory`, an existing
 * folder (never a symlink) passes too. `hidden`: the folder is the bot's
 * hidden one, where `research` and `skills` are not the bot's. `linked`: a hard link
 * passes, for a caller that looks at it itself.
 */
export function checkBotFolderPath(requested: unknown, botDir: string, deps: BotFolderDeps = defaultDeps, opts: { directory?: boolean; hidden?: boolean; linked?: boolean } = {}): BotFolderCheck {
  if (typeof requested !== 'string' || requested.length === 0) return { ok: false, reason: 'a file path is required' };
  if (requested.includes('\0')) return { ok: false, reason: 'the path is malformed' };
  // `..` is refused outright: resolved by text it would skip a symlink the
  // shell or the file tool follows (`link/../x` lands beside the link's target).
  if (requested.split(/[\\/]+/).includes('..')) return { ok: false, reason: 'a path with ".." is not used; name it from the bot folder' };
  // Windows opens `a.txt.`, `a.txt::$DATA` and `a.txt` as one file.
  if ((deps.platform ?? process.platform) === 'win32' && (namesWin32Stream(requested) || requested.replace(/^[\\/]{2}[?.][\\/]|^[A-Za-z]:/, '').split(/[\\/]+/).some((s) => s !== '' && s !== '.' && isWin32UnsafeName(s)))) {
    return { ok: false, reason: 'Windows does not take that name as it is written' };
  }
  let realDir: string;
  try {
    realDir = deps.realpath(botDir);
  } catch {
    return { ok: false, reason: 'the bot folder is not readable' };
  }
  const lexical = path.resolve(botDir, requested);
  const rel = inside(botDir, lexical) ?? inside(realDir, lexical);
  if (rel === null || (rel === '' && !opts.directory)) return { ok: false, reason: 'it is outside the bot folder' };
  const notYours = opts.hidden ? hiddenRefusal(rel) : null;
  if (notYours) return { ok: false, reason: notYours };
  const hit = botFolderProtectedName(rel);
  if (hit) return { ok: false, reason: `it is a protected file (${hit})` };
  // The nearest existing parent, with symlinks followed, stays inside.
  const missing: string[] = [];
  let cursor = lexical;
  for (;;) {
    if (deps.lstat(cursor)) break;
    const parent = path.dirname(cursor);
    if (parent === cursor) return { ok: false, reason: 'no part of the path exists' };
    missing.unshift(path.basename(cursor));
    cursor = parent;
  }
  let realParent: string;
  try {
    realParent = deps.realpath(cursor);
  } catch {
    return { ok: false, reason: 'the path could not be resolved' };
  }
  const real = missing.length > 0 ? path.join(realParent, ...missing) : realParent;
  const realRel = inside(realDir, real);
  if (realRel === null || (realRel === '' && !opts.directory)) return { ok: false, reason: 'it resolves outside the bot folder' };
  const notYoursReal = opts.hidden ? hiddenRefusal(realRel) : null;
  if (notYoursReal) return { ok: false, reason: notYoursReal };
  const realHit = botFolderProtectedName(realRel);
  if (realHit) return { ok: false, reason: `it is a protected file (${realHit})` };
  if (missing.length === 0) {
    // The final component exists: a regular file, never a link to elsewhere.
    const st = deps.lstat(lexical);
    if (!st) return { ok: false, reason: 'the path could not be resolved' };
    if (st.isSymbolicLink()) return { ok: false, reason: 'it is a symbolic link' };
    if (!st.isFile() && !(opts.directory && st.isDirectory())) return { ok: false, reason: 'it is not a regular file' };
    // The same file has another name, maybe outside the folder.
    if (!opts.linked && st.isFile() && Number(st.nlink) > 1) return { ok: false, reason: 'it is a hard link' };
  }
  return { ok: true, real };
}
