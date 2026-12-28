// Adapted from stablyai/orca@0d01757c8 (src/main/bots/bot-import-sources.ts and src/cli/bots/bot-import-read-refusal.ts), MIT
//
// ─── Bring over a bot from OpenClaw or Hermes (shared/botImportApps.ts) ────
//
// Main finds the bots another app keeps in its own folder on this computer
// and reads a fixed list of files from one: never a walk of the folder.
//
//   OpenClaw  SOUL.md, IDENTITY.md, AGENTS.md → the job;
//             skills/<name>/SKILL.md with up to 8 .md files beside it
//   Hermes    SOUL.md → the job; skills/<name>/ and skills/<group>/<name>/,
//             minus those skills/.bundled_manifest lists (shipped with Hermes)
//
// Never read: config.yaml, openclaw.json (model, channels, tools), notes
// (memory/, memories/, USER.md), schedules (cron/), sessions, databases, and
// any name or folder the never-read rules list.
//
// Every file is opened without following a link (O_NOFOLLOW; on Windows the
// real path before and after the open must match), must be a regular file,
// and its real path must be exactly the path under the bot's folder as
// recorded when the list was made: a link or junction anywhere below that
// folder refuses the file. What is read becomes a bot file's document and
// goes through readBotPackage, so every check of a bot file applies.

import { myHermesProfileDir } from './myHermes';
import { parseSkillFrontmatter } from './skillFrontmatter';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import YAML from 'yaml';
import { BOT_JOB_MAX, HERMES_PROFILE_RE, isHermesEngine, normalizeBotName, type BotProfile } from '../../shared/bot';
import { BOT_PACKAGE_FORMAT, BOT_PACKAGE_LIMITS, BOT_PACKAGE_VERSION, type BotImportPreview, type BotPackageDoc, type BotPackageSkill } from '../../shared/botPackage';
import { BOT_IMPORT_APP_LIMITS, BOT_IMPORT_APP_NAMES, botNameFromId, type BotImportApp, type BotImportAppEntry } from '../../shared/botImportApps';
import { SKILL_LIMITS, SKILL_NAME_RE, SKILL_REFERENCE_NAME_RE } from '../../shared/botSkill';
import { SECRET_DIR_SEGMENTS, SECRET_FILE_NAMES } from '../../shared/secretGuard';
import { scanBotText, withoutHiddenText } from '../../shared/botTextScan';
import { readBotPackage } from './botPackage';

// ── The never-read rules (a second fence behind the allow-list) ────────────

const NEVER_FILE = /^(?:\.env.*|auth.*\.json|openclaw\.json|clawdbot\.json|moltbot\.json|config\.ya?ml|auth-profiles.*|.*\.(?:pem|key|p12|keychain|keychain-db|sqlite|db|db-wal|db-shm))$|secret|token|credential|password/i;
const NEVER_DIRS = new Set(['credentials', 'devices', 'identity', 'sessions', 'vault', 'mcp-tokens', 'logs', 'sandboxes', 'codex-home', 'node_modules', 'memory', 'memories', 'cron', ...SECRET_DIR_SEGMENTS]);

/** Why a path under a bot's folder is never read, or null. Pure. */
export function neverReadReason(rel: string): string | null {
  const parts = rel.split(/[\\/]+/).filter(Boolean);
  const name = parts.at(-1) ?? '';
  if (parts.slice(0, -1).some((p) => NEVER_DIRS.has(p.toLowerCase()))) return 'it is in a folder that holds keys, logins, notes or history';
  if (NEVER_FILE.test(name) || SECRET_FILE_NAMES.some((re) => re.test(name))) return 'its name says it may hold keys or logins';
  return null;
}

// ── Reading one file ─────────────────────────────────────────────────────────

export type SafeRead = { ok: true; text: string } | { ok: false; why: 'missing' | 'link' | 'not-a-file' | 'too-big' | 'never-read' | 'unreadable' };

export interface ReadFs {
  platform: NodeJS.Platform;
  openSync: typeof fs.openSync;
  fstatSync: typeof fs.fstatSync;
  readSync: typeof fs.readSync;
  closeSync: typeof fs.closeSync;
  realpath: (p: string) => string;
  lstatSync: typeof fs.lstatSync;
  readdirSync: (p: string) => fs.Dirent[];
}

export const NODE_FS: ReadFs = {
  platform: process.platform,
  openSync: fs.openSync,
  fstatSync: fs.fstatSync,
  readSync: fs.readSync,
  closeSync: fs.closeSync,
  realpath: (p) => fs.realpathSync.native(p),
  lstatSync: fs.lstatSync,
  readdirSync: (p) => fs.readdirSync(p, { withFileTypes: true }),
};

/** The same calls, each answering later (readUnderAsync). */
export interface AsyncReadFs {
  platform: NodeJS.Platform;
  openSync: (p: string, flags: number) => Promise<number>;
  fstatSync: (fd: number, opts: { bigint: true }) => Promise<fs.BigIntStats>;
  readSync: (fd: number, buf: Buffer, offset: number, length: number, position: number) => Promise<number>;
  closeSync: (fd: number) => Promise<void>;
  realpath: (p: string) => Promise<string>;
  lstatSync: (p: string, opts: { bigint: true }) => Promise<fs.BigIntStats>;
  /** At most `max` entries of a folder; `more`: it holds more. */
  entries: (p: string, max: number) => Promise<{ list: fs.Dirent[]; more: boolean }>;
}

export const NODE_FS_ASYNC: AsyncReadFs = {
  platform: process.platform,
  openSync: (p, flags) => promisify(fs.open)(p, flags),
  fstatSync: (fd, opts) => promisify<number, { bigint: true }, fs.BigIntStats>(fs.fstat)(fd, opts),
  readSync: async (fd, buf, offset, length, position) => (await promisify(fs.read)(fd, buf, offset, length, position)).bytesRead,
  closeSync: promisify(fs.close),
  realpath: (p) => promisify(fs.realpath.native)(p),
  lstatSync: (p, opts) => fs.promises.lstat(p, opts),
  entries: async (p, max) => {
    const list: fs.Dirent[] = [];
    // Read as it goes: a huge folder is left at the limit.
    for await (const e of await fs.promises.opendir(p)) {
      if (list.length >= max) return { list, more: true };
      list.push(e);
    }
    return { list, more: false };
  },
};

// Exact everywhere a name came from readdir and a root from realpath; on
// Windows only, a drive letter may differ in case.
const samePath = (a: string, b: string, platform: NodeJS.Platform): boolean => (platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);

/** A file's identity, exact (bigint ids: a 64-bit NTFS id fits). */
const fileId = (s: { dev: number | bigint; ino: number | bigint }): string => `${s.dev}:${s.ino}`;

/** Read `rel` under `folderReal` (a real path recorded at list time), at
 *  most `maxBytes`: no link or junction anywhere below the folder, a regular
 *  file, and its real path exactly folder + rel. */
function* readSteps(folderReal: string, rel: string, maxBytes: number, fsx: ReadFs | AsyncReadFs, opts: { cut?: boolean }): Generator<unknown, SafeRead & { cut?: true }, never> {
  if (neverReadReason(rel)) return { ok: false, why: 'never-read' };
  const parts = rel.split('/').filter(Boolean);
  if (parts.some((p) => p === '.' || p === '..')) return { ok: false, why: 'never-read' };
  const target = path.join(folderReal, ...parts);
  let before: string;
  try {
    before = yield fsx.realpath(target);
  } catch {
    return { ok: false, why: 'missing' };
  }
  if (!samePath(before, target, fsx.platform)) return { ok: false, why: 'link' };
  // Only a regular file is opened: a FIFO or a device would block the open.
  let pre: fs.BigIntStats;
  try {
    pre = yield fsx.lstatSync(target, { bigint: true });
  } catch {
    return { ok: false, why: 'missing' };
  }
  if (!pre.isFile()) return { ok: false, why: pre.isSymbolicLink() ? 'link' : 'not-a-file' };
  // A hard link reads another file under a name the list allows.
  if (Number(pre.nlink) > 1) return { ok: false, why: 'link' };
  let fd: number | null = null;
  try {
    // POSIX: the last part is never followed, and a FIFO swapped in after
    // the check does not block. Windows has neither flag: the real path is
    // taken again once the file is open.
    const flags = fs.constants.O_RDONLY | (fsx.platform === 'win32' ? 0 : fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    fd = yield fsx.openSync(target, flags);
    const st: fs.BigIntStats = yield fsx.fstatSync(fd, { bigint: true });
    if (!st.isFile()) return { ok: false, why: 'not-a-file' };
    // The file opened is the one checked.
    if (fileId(st) !== fileId(pre)) return { ok: false, why: 'link' };
    if (!samePath(yield fsx.realpath(target), target, fsx.platform)) return { ok: false, why: 'link' };
    const buf = Buffer.alloc(maxBytes + 1);
    const n: number = yield fsx.readSync(fd, buf, 0, buf.length, 0);
    // Node has no descriptor-relative open: the path is checked once more
    // after the read, so a folder swapped in and back around the open is
    // seen (its file is not the one at the path now).
    if (!samePath(yield fsx.realpath(target), target, fsx.platform) || fileId(yield fsx.lstatSync(target, { bigint: true })) !== fileId(st)) return { ok: false, why: 'link' };
    if (n > maxBytes) {
      if (!opts.cut) return { ok: false, why: 'too-big' };
      return { ok: true, text: buf.subarray(0, maxBytes).toString('utf8'), cut: true };
    }
    return { ok: true, text: buf.subarray(0, n).toString('utf8') };
  } catch (err) {
    return { ok: false, why: (err as NodeJS.ErrnoException)?.code === 'ELOOP' ? 'link' : 'unreadable' };
  } finally {
    if (fd !== null) try { yield fsx.closeSync(fd); } catch { /* already closed */ }
  }
}

export function readUnder(folderReal: string, rel: string, maxBytes: number, fsx: ReadFs = NODE_FS, opts: { cut?: boolean } = {}): SafeRead & { cut?: true } {
  const run = readSteps(folderReal, rel, maxBytes, fsx, opts);
  let step = run.next();
  while (!step.done) step = run.next(step.value as never);
  return step.value;
}

/** `readUnder`, the same steps without holding up the caller's thread. */
export async function readUnderAsync(folderReal: string, rel: string, maxBytes: number, fsx: AsyncReadFs = NODE_FS_ASYNC, opts: { cut?: boolean } = {}): Promise<SafeRead & { cut?: true }> {
  const run = readSteps(folderReal, rel, maxBytes, fsx, opts);
  let step = run.next();
  while (!step.done) {
    let got: unknown;
    try {
      got = await step.value;
    } catch (err) {
      step = run.throw(err);
      continue;
    }
    step = run.next(got as never);
  }
  return step.value;
}

/** The plain child folders of `dirReal` (no link, no hidden one), sorted. */
function childDirs(dirReal: string, fsx: ReadFs): string[] {
  try {
    return fsx.readdirSync(dirReal).filter((d) => d.isDirectory() && !d.isSymbolicLink() && !d.name.startsWith('.')).map((d) => d.name).sort();
  } catch {
    return [];
  }
}

/** The real path of an app's own folder (it may itself be a link, as
 *  home or /tmp can be: the boundary starts there), or null. */
function rootDir(p: string, fsx: ReadFs, home?: string): string | null {
  try {
    const real = fsx.realpath(p);
    if (!fsx.lstatSync(real).isDirectory()) return null;
    // An app folder that leads to `/`, a drive root or home is not one.
    if (path.parse(real).root === real) return null;
    if (home !== undefined) {
      let homeReal = home;
      try { homeReal = fsx.realpath(home); } catch { /* as given */ }
      if (samePath(real, homeReal, fsx.platform)) return null;
    }
    return real;
  } catch {
    return null;
  }
}

/** The real path of `p` when it is a folder reached through no link, else null. */
function realDir(p: string, fsx: ReadFs): string | null {
  try {
    const real = fsx.realpath(p);
    if (!samePath(real, p, fsx.platform)) return null;
    return fsx.lstatSync(real).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

// ── Each app's layout ───────────────────────────────────────────────────────

const APP_LAYOUT: Readonly<Record<BotImportApp, {
  /** The files the job is made from, in order. */
  jobFiles: readonly string[];
  /** Skills may sit one folder deeper (skills/<group>/<name>/). */
  groupedSkills: boolean;
  /** skills/.bundled_manifest lists the skills shipped with the app. */
  bundledManifest: boolean;
  /** Its profiles are what a My Hermes bot runs on. */
  myHermes: boolean;
}>> = {
  openclaw: { jobFiles: ['SOUL.md', 'IDENTITY.md', 'AGENTS.md'], groupedSkills: false, bundledManifest: false, myHermes: false },
  hermes: { jobFiles: ['SOUL.md'], groupedSkills: true, bundledManifest: true, myHermes: true },
};

// ── Finding the bots ────────────────────────────────────────────────────────

/** A folder found, with what reading it needs. Held in main only. */
export interface FoundBot extends BotImportAppEntry {
  /** The bot's folder, real, as recorded at list time. */
  folderReal: string;
  /** Hermes: the profile name. */
  profile?: string;
}

/** The key of a folder: its app and real path, hashed. Pure. */
export function importKey(app: BotImportApp, folderReal: string): string {
  return createHash('sha256').update(`wmux-import\0${app}\0${folderReal}`).digest('hex');
}

/** An env-given root, real, or null when it is not a folder or is too wide
 *  (`/`, a drive root, home itself). */
export function envRoot(v: string | undefined, home: string, fsx: ReadFs): string | null {
  if (!v || !path.isAbsolute(v)) return null;
  let real: string;
  try {
    real = fsx.realpath(v);
    if (!fsx.lstatSync(real).isDirectory()) return null;
  } catch {
    return null;
  }
  let homeReal = home;
  try { homeReal = fsx.realpath(home); } catch { /* compare as given */ }
  if (path.parse(real).root === real || samePath(real, homeReal, fsx.platform)) return null;
  return real;
}

const AGENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
// One line only: an unfilled template ("- **Name:**" then a hint on the
// next line) gives no name.
const IDENTITY_NAME_RE = /^[ \t*-]*\**name\**[ \t]*:[ \t]*\**[ \t]*(.*?)[ \t]*$/im;

/** IDENTITY.md without its name lines. Pure. */
export function withoutNameLines(text: string): string {
  return text.split('\n').filter((l) => !/^[ \t*-]*\**name\**[ \t]*:/i.test(l)).join('\n');
}

/** The name IDENTITY.md gives, cleaned, or null. */
function identityName(folderReal: string, fsx: ReadFs): string | null {
  const r = readUnder(folderReal, 'IDENTITY.md', 16 * 1024, fsx);
  if (!r.ok) return null;
  const m = IDENTITY_NAME_RE.exec(r.text);
  // Emphasis around the value (**, _) is not part of the name.
  const raw = m?.[1]?.replace(/^[*_\s]+|[*_\s]+$/g, '').trim();
  if (!raw || raw.length > 120 || raw.startsWith('(') || scanBotText(raw).some((f) => f.kind === 'secret')) return null;
  return normalizeBotName(withoutHiddenText(raw)) ?? null;
}

const shown = (p: string, home: string): string => (p === home || p.startsWith(home + path.sep) ? `~${p.slice(home.length)}` : p);

/** A real folder shown with `~` when it is under home (or home's real path). */
function shownFolder(real: string, home: string, fsx: ReadFs): string {
  let homeReal = home;
  try { homeReal = fsx.realpath(home); } catch { /* as given */ }
  return real === homeReal || real.startsWith(homeReal + path.sep) ? `~${real.slice(homeReal.length)}` : shown(real, home);
}

export interface FindDeps {
  home: string;
  env: NodeJS.ProcessEnv;
  fsx?: ReadFs;
}

function findOpenClaw({ home, env, fsx = NODE_FS }: FindDeps): { bots: FoundBot[]; looked: string } {
  const fromEnv = envRoot(env.OPENCLAW_STATE_DIR, home, fsx);
  const roots = fromEnv ? [fromEnv] : ['.openclaw', '.clawdbot', '.moltbot'].map((n) => path.join(home, n));
  const root = fromEnv ?? roots.map((r) => rootDir(r, fsx, home)).find(Boolean) ?? null;
  const looked = shown(fromEnv ?? roots[0], home);
  if (!root) return { bots: [], looked };
  const agents = childDirs(path.join(root, 'agents'), fsx).filter((id) => AGENT_ID_RE.test(id));
  const ids = agents.length > 0 ? agents : realDir(path.join(root, 'workspace'), fsx) ? ['main'] : [];
  const bots: FoundBot[] = [];
  for (const id of ids) {
    const folder = [...(id === 'main' ? [path.join(root, 'workspace')] : []), path.join(root, `workspace-${id}`), path.join(root, 'workspace', id)]
      .map((p) => realDir(p, fsx))
      .find(Boolean);
    if (!folder || !exists(folder, 'SOUL.md', fsx)) continue;
    bots.push({
      key: importKey('openclaw', folder),
      app: 'openclaw',
      name: identityName(folder, fsx) ?? botNameFromId(id),
      shownPath: shownFolder(folder, home, fsx),
      ...(fromEnv ? { fromEnv: 'OPENCLAW_STATE_DIR' } : {}),
      folderReal: folder,
    });
    if (bots.length >= BOT_IMPORT_APP_LIMITS.PER_APP) break;
  }
  return { bots, looked };
}

/** Whether `rel` under the folder is a plain file reached through no link. */
function exists(folderReal: string, rel: string, fsx: ReadFs): boolean {
  const p = path.join(folderReal, rel);
  try {
    return samePath(fsx.realpath(p), p, fsx.platform) && fsx.lstatSync(p).isFile();
  } catch {
    return false;
  }
}

function findHermes({ home, env, fsx = NODE_FS }: FindDeps): { bots: FoundBot[]; looked: string } {
  // A $HERMES_HOME of one profile names its root (…/profiles/<n> dropped).
  const given = env.HERMES_HOME?.replace(/[\\/]profiles[\\/][^\\/]+[\\/]?$/, '');
  const fromEnv = envRoot(given, home, fsx);
  const candidates = fromEnv
    ? [fromEnv]
    : [path.join(home, '.hermes'), ...(fsx.platform === 'win32' && env.LOCALAPPDATA ? [path.join(env.LOCALAPPDATA, 'hermes')] : [])];
  const root = fromEnv ?? candidates.map((r) => rootDir(r, fsx, home)).find(Boolean) ?? null;
  const looked = shown(fromEnv ?? candidates[0], home);
  if (!root) return { bots: [], looked };
  const bots: FoundBot[] = [];
  const add = (folder: string, profile: string): void => {
    if (!exists(folder, 'SOUL.md', fsx)) return;
    bots.push({
      key: importKey('hermes', folder),
      app: 'hermes',
      name: profile === 'default' ? 'Hermes' : botNameFromId(profile),
      shownPath: shownFolder(folder, home, fsx),
      ...(fromEnv ? { fromEnv: 'HERMES_HOME' } : {}),
      folderReal: folder,
      profile,
    });
  };
  add(root, 'default');
  for (const n of childDirs(path.join(root, 'profiles'), fsx)) {
    if (bots.length >= BOT_IMPORT_APP_LIMITS.PER_APP) break;
    if (n === 'default' || !HERMES_PROFILE_RE.test(n)) continue;
    const folder = realDir(path.join(root, 'profiles', n), fsx);
    if (folder) add(folder, n);
  }
  return { bots, looked };
}

/** Every bot OpenClaw and Hermes keep on this computer, marked when a bot
 *  here already came from it or runs on it (My Hermes). */
export function findImportableBots(deps: FindDeps, bots: readonly BotProfile[] = []): { bots: FoundBot[]; looked: string[] } {
  const oc = findOpenClaw(deps);
  const he = findHermes(deps);
  const found = [...oc.bots, ...he.bots].map((b) => markFound(deps, b, bots));
  return { bots: found, looked: [oc.looked, he.looked] };
}

/** `b` marked when a bot here already came from its folder, or runs on it
 *  (My Hermes). */
export function markFound(deps: FindDeps, b: FoundBot, bots: readonly BotProfile[]): FoundBot {
  const fsx = deps.fsx ?? NODE_FS;
  const plain: FoundBot = { ...b };
  delete plain.importedAs;
  delete plain.usedBy;
  const already = bots.find((x) => x.importedFrom?.key === b.key);
  const user = APP_LAYOUT[b.app].myHermes ? bots.find((x) => isHermesEngine(x.engine) && x.engine.kind === 'acp' && x.engine.mode === 'own' && myHermesFolder(deps, x.engine.profile ?? 'default', fsx) === b.folderReal) : undefined;
  return {
    ...plain,
    ...(already ? { importedAs: { botId: already.id, name: already.name } } : {}),
    ...(user ? { usedBy: { botId: user.id, name: user.name } } : {}),
  };
}

/** The real folder a My Hermes bot's profile uses, or null. */
function myHermesFolder({ home }: FindDeps, profile: string, fsx: ReadFs): string | null {
  if (!HERMES_PROFILE_RE.test(profile)) return null;
  // The folder My Hermes itself runs in (myHermes.ts), on every platform.
  try {
    return fsx.realpath(myHermesProfileDir(home, profile));
  } catch {
    return null;
  }
}

/** The entry as the renderer gets it: no real path, no profile. Pure. */
export function entryOf(b: FoundBot): BotImportAppEntry {
  return {
    key: b.key,
    app: b.app,
    name: b.name,
    shownPath: b.shownPath,
    ...(b.fromEnv ? { fromEnv: b.fromEnv } : {}),
    ...(b.importedAs ? { importedAs: b.importedAs } : {}),
    ...(b.usedBy ? { usedBy: b.usedBy } : {}),
  };
}

// ── Turning one into a bot file's document ──────────────────────────────────

/** A skill's SKILL.md made into the form a wmux skill takes: name a slug,
 *  version 1.0.0, only name/description/version in its front matter.
 *  Returns what was dropped from the front matter, its fields as they were,
 *  the body, and the description before its cut. */
export function convertSkill(folderName: string, text: string): { ok: true; name: string; content: string; dropped: string[]; fields: Record<string, unknown>; body: string; described: string; unread?: true } | { ok: false; why: string } {
  const body0 = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const m = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(body0);
  let fields: Record<string, unknown> = {};
  let unread = false;
  if (m) {
    try {
      const parsed = YAML.parse(m[1], { maxAliasCount: 0 }) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) fields = parsed as Record<string, unknown>;
    } catch {
      // Not strict YAML (an unquoted "description: Use when: …"): the plain
      // `key: value` lines are taken as they are.
      unread = true;
      for (const line of m[1].split(/\r?\n/)) {
        const kv = /^([A-Za-z][\w-]*)[ \t]*:[ \t]*(.*)$/.exec(line);
        if (kv && !Object.hasOwn(fields, kv[1])) fields[kv[1]] = kv[2].replace(/^["']|["']$/g, '').trim();
      }
    }
  }
  const body = (m ? body0.slice(m[0].length) : body0).replace(/\r\n/g, '\n').trim();
  const nameSource = typeof fields.name === 'string' ? fields.name : folderName;
  const name = nameSource.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, SKILL_LIMITS.NAME_MAX);
  if (!SKILL_NAME_RE.test(name)) return { ok: false, why: 'its name cannot be a skill name here' };
  const firstLine = body.split('\n').map((l) => l.replace(/^#+\s*/, '').trim()).find(Boolean) ?? '';
  // A run of hyphens would end the front matter early when it is read.
  const described = withoutHiddenText(typeof fields.description === 'string' ? fields.description : firstLine).replace(/\s+/g, ' ').replace(/-{3,}/g, '–').trim();
  const description = described.slice(0, SKILL_LIMITS.DESCRIPTION_MAX).replace(/[\uD800-\uDBFF]$/, '');
  if (!description) return { ok: false, why: 'it has no description' };
  if (!body) return { ok: false, why: 'it is empty' };
  const dropped = Object.keys(fields).filter((k) => k !== 'name' && k !== 'description');
  const content = `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\nversion: 1.0.0\n---\n\n${body}\n`;
  // Read back as a wmux skill is read, so a failure says why.
  const back = parseSkillFrontmatter(content);
  if (!back.ok) return { ok: false, why: `it does not read as a skill here (${back.error})` };
  return { ok: true, name, content, dropped, fields, body, described, ...(unread ? { unread: true as const } : {}) };
}

/** The job from its sources: every source key-scanned whole first (a key
 *  anywhere refuses), then joined and cut at a paragraph to fit. */
export function jobFrom(sources: string[], raw: string[] = sources): { ok: true; job?: string; shortened: boolean } | { ok: false } {
  if (raw.some((s) => scanBotText(s).some((f) => f.kind === 'secret'))) return { ok: false };
  const joined = withoutHiddenText(sources.map((s) => s.replace(/\r\n/g, '\n').trim()).filter(Boolean).join('\n\n'));
  if (!joined) return { ok: true, shortened: false };
  if (joined.length <= BOT_JOB_MAX) return { ok: true, job: joined, shortened: false };
  const cut = joined.slice(0, BOT_JOB_MAX);
  const at = cut.lastIndexOf('\n\n');
  return { ok: true, job: (at > BOT_JOB_MAX / 2 ? cut.slice(0, at) : cut).trim(), shortened: true };
}

const JOB_FILE_WHY: Record<Exclude<SafeRead, { ok: true }>['why'], string> = {
  missing: 'is missing',
  link: 'is a link',
  'not-a-file': 'is not a file',
  'too-big': 'is too large',
  'never-read': 'has a name that may hold keys',
  unreadable: 'could not be read',
};

const WHY: Record<Exclude<SafeRead, { ok: true }>['why'], string> = {
  missing: 'its SKILL.md is missing',
  link: 'it is reached through a link',
  'not-a-file': 'its SKILL.md is not a file',
  'too-big': 'it is too large',
  'never-read': 'its name says it may hold keys or logins',
  unreadable: 'it could not be read',
};

type CardFits = (files: { content: string; references: Array<{ name: string; content: string }> }) => boolean;

/** The bot `found` holds, read and checked as a bot file: its preview and
 *  document, or why not. */
export function readAppBot(found: FoundBot, cardFits: CardFits, fsx: ReadFs = NODE_FS): { ok: true; doc: BotPackageDoc; preview: BotImportPreview } | { ok: false; code: 'invalid' | 'refused'; message: string } {
  const appName = BOT_IMPORT_APP_NAMES[found.app];
  const layout = APP_LAYOUT[found.app];
  const sourceNames = layout.jobFiles;
  const sources: string[] = [];
  const raw: string[] = [];
  let sourceCut = false;
  for (const n of sourceNames) {
    // A long file is read to its cap: the job is cut to fit anyway.
    const r = readUnder(found.folderReal, n, BOT_IMPORT_APP_LIMITS.JOB_SOURCE_BYTES, fsx, { cut: true });
    // IDENTITY's name line is the bot's name, shown on its own line.
    if (r.ok) { raw.push(r.text); sources.push(n === 'IDENTITY.md' ? withoutNameLines(r.text) : r.text); if (r.cut) sourceCut = true; }
    else if (r.why !== 'missing') return { ok: false, code: 'refused', message: `${n} of ${found.name} in ${appName} ${JOB_FILE_WHY[r.why]}, so it is not brought over.` };
  }
  const job = jobFrom(sources, raw);
  if (!job.ok) return { ok: false, code: 'refused', message: `${found.name} in ${appName} holds a key in its persona files, so it is not brought over.` };

  const dropped: BotImportPreview['droppedSkills'] = [];
  const notes: string[] = [];
  const skills: BotPackageSkill[] = [];
  const bundled = new Set<string>();
  if (layout.bundledManifest) {
    const r = readUnder(found.folderReal, 'skills/.bundled_manifest', 64 * 1024, fsx);
    if (r.ok) for (const line of r.text.split('\n')) { const n = line.split(':')[0]?.trim(); if (n) bundled.add(n); }
  }
  let bundledSkipped = 0;
  const skillDirs: string[] = [];
  for (const d of childDirs(path.join(found.folderReal, 'skills'), fsx)) {
    if (exists(found.folderReal, `skills/${d}/SKILL.md`, fsx)) skillDirs.push(d);
    else if (layout.groupedSkills) for (const sub of childDirs(path.join(found.folderReal, 'skills', d), fsx)) skillDirs.push(`${d}/${sub}`);
  }
  for (const rel of skillDirs) {
    const folderName = withoutHiddenText(rel.split('/').at(-1) ?? rel).slice(0, 64);
    if (bundled.has(folderName)) { bundledSkipped++; continue; }
    if (skills.length >= BOT_PACKAGE_LIMITS.SKILLS) { dropped.push({ name: folderName, why: `over the ${BOT_PACKAGE_LIMITS.SKILLS} skills one bot can have waiting` }); continue; }
    const never = neverReadReason(`skills/${rel}/SKILL.md`);
    if (never) { dropped.push({ name: folderName, why: never }); continue; }
    const r = readUnder(found.folderReal, `skills/${rel}/SKILL.md`, SKILL_LIMITS.BODY_MAX, fsx);
    if (!r.ok) { if (r.why !== 'missing') dropped.push({ name: folderName, why: WHY[r.why] }); continue; }
    const conv = convertSkill(folderName, r.text);
    if (!conv.ok) { dropped.push({ name: folderName, why: conv.why }); continue; }
    if (skills.some((s) => s.name === conv.name)) { dropped.push({ name: folderName, why: 'another skill has its name' }); continue; }
    const refs: Array<{ name: string; text: string }> = [];
    let entries: fs.Dirent[] = [];
    try { entries = fsx.readdirSync(path.join(found.folderReal, 'skills', ...rel.split('/'))); } catch { entries = []; }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (refs.length >= BOT_IMPORT_APP_LIMITS.REFERENCES) break;
      if (e.name === 'SKILL.md' || !e.isFile() || !SKILL_REFERENCE_NAME_RE.test(e.name.toLowerCase()) || !e.name.endsWith('.md')) continue;
      const ref = readUnder(found.folderReal, `skills/${rel}/${e.name}`, SKILL_LIMITS.REFERENCE_MAX, fsx);
      // A.md and a.md would be one reference here: the first is kept.
      if (ref.ok && !refs.some((x) => x.name === e.name.toLowerCase())) refs.push({ name: e.name.toLowerCase(), text: ref.text });
    }
    // A key in one skill leaves that skill out, not the whole bot.
    if ([r.text, ...refs.map((x) => x.text)].some((t) => scanBotText(t).some((f) => f.kind === 'secret'))) { dropped.push({ name: conv.name, why: 'it holds a key' }); continue; }
    const withRefs = { content: conv.content, references: refs.map((x) => ({ name: x.name, content: withoutHiddenText(x.text) })) };
    const fits = refs.length > 0 && cardFits(withRefs);
    skills.push({ name: conv.name, skill: conv.content, references: fits ? refs : [] });
    if (refs.length > 0 && !fits) notes.push(`The reference files of the skill ${conv.name} (too big for its approval card; the skill comes alone)`);
    const keys = conv.dropped.filter((k) => !scanBotText(k).some((f) => f.kind === 'secret')).map((k) => withoutHiddenText(k).slice(0, 40));
    if (keys.length > 0) notes.push(`From the skill ${conv.name}: ${keys.slice(0, 6).join(', ')} (not used here)`);
    if (conv.unread) notes.push(`The front matter of the skill ${conv.name} (not plain YAML; its name and description lines were taken as they are)`);
  }

  const doc: BotPackageDoc = {
    format: BOT_PACKAGE_FORMAT,
    version: BOT_PACKAGE_VERSION,
    bot: { name: found.name, ...(job.job ? { job: job.job } : {}), template: 'custom', engine: { kind: 'claude-sdk' }, triggers: [] },
    skills,
  };
  // Within a bot file's size, in bytes, before it is read as one.
  while (doc.skills.length > 0 && Buffer.byteLength(JSON.stringify(doc), 'utf8') > BOT_PACKAGE_LIMITS.BYTES) {
    const last = doc.skills.pop();
    if (last) dropped.push({ name: last.name, why: 'the bot would be too large with it' });
  }
  const label = `${appName} on this computer`;
  const read = readBotPackage(JSON.stringify(doc), label, cardFits);
  // Its own words: the owner picked a bot, not a file.
  if (!read.ok) return { ...read, message: read.message.replace(/so this file is not added/, 'so it is not brought over').replace(/ in this file/, '') };
  if (bundledSkipped > 0) notes.unshift(`${bundledSkipped} skill${bundledSkipped === 1 ? '' : 's'} that came with ${appName} (${appName} has them already)`);
  const stays = [
    'Its model and sign-in (it runs on Claude here)',
    'Its channels and chat history',
    'Its notes',
    'Its schedules (set them up again in its chat)',
    'Its tools (MCP servers)',
  ];
  return {
    ok: true,
    doc: read.doc,
    preview: {
      ...read.preview,
      source: { kind: 'app', app: found.app, shownPath: found.shownPath },
      ...(job.shortened || sourceCut ? { jobShortened: true as const } : {}),
      droppedSkills: [...dropped, ...read.preview.droppedSkills].slice(0, 21),
      notIncluded: [...stays, ...notes, ...read.preview.notIncluded].slice(0, 21),
    },
  };
}

/** Home for discovery: the user's home folder. */
export const homeDir = (): string => os.homedir();
