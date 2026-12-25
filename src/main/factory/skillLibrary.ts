// ─── The owner's own skills, read from a file or a folder ──────────────────
//
// The owner picks a SKILL.md or a skill's folder in main's own dialog; main
// reads it (readSkillSource) into a wmux skill: a header of name, description
// and version, up to eight documents beside it under plain names, invisible
// characters taken out. What is changed, left out or worth a look is listed.
// Nothing in the folder is run, and a script is never part of the skill.
//
// Keeping it (SkillLibrary) approves nothing: no bot and no worker reads this
// store. The owner gives a kept skill to bots in the skill window
// (skillWindow.ts), which shows it whole and copies it into each bot.
//
// On disk: <wmuxDir>/factory/skill-library/<id>.json, one per skill.

import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { atomicWriteJSONSync } from '../../daemon/util/atomicWrite';
import { SKILL_LIBRARY_LIMITS, SKILL_LIMITS, SKILL_NAME_RE, SKILL_REFERENCE_NAME_RE, SKILL_VERSION_RE, skillVersionNewer, type LibrarySkillView, type SkillDraftView, type SkillLeftOutWhy } from '../../shared/botSkill';
import { hasHiddenText, scanBotText, withoutHiddenText } from '../../shared/botTextScan';
import { NODE_FS_ASYNC, convertSkill, neverReadReason, readUnderAsync, type AsyncReadFs } from './botImportApps';
import { skillHash, storedKeyIn, validateSkillProposal, type SkillFiles } from './botSkills';
import { redactStoredSecrets } from './secretRedaction';
import { readVersionedFile } from './versionedFile';

const FILE_VERSION = 1;
const LIBRARY_ID_RE = /^skl-[A-Za-z0-9_-]{12}$/;
const SKILL_FILE = 'SKILL.md';
const DOCUMENT_RE = /\.(md|txt)$/i;
const SCRIPT_RE = /\.(py|js|mjs|cjs|ts|sh|bash|zsh|ps1|bat|cmd|rb|pl|php|go|rs|swift|applescript|command|exe|jar)$/i;
const LICENSE_RE = /^(licen[sc]e|copying|notice)(\.(md|txt))?$/i;

export type DraftSkill = Omit<SkillDraftView, 'token' | 'files' | 'replaces'> & { files: SkillFiles };

/** At most `max` characters, none of them halved. */
const cut = (s: string, max: number): string => (s.length <= max ? s : s.slice(0, max).replace(/[\uD800-\uDBFF]$/, ''));

/** A shown file name or path: safe characters, short. */
const shown = (s: string, max = 120): string => cut(withoutHiddenText(s).replace(/[\r\n\t]+/g, ' ').trim(), max);

/** Not text: a zero byte, or bytes that are no UTF-8. */
const notText = (s: string): boolean => s.includes('\0') || s.includes('\uFFFD');

const kb = (bytes: number): string => `${Math.ceil(bytes / 1024)} KB`;

/** The start of a description that fits: whole sentences, else whole words. Pure. */
export function shortDescription(text: string, max: number = SKILL_LIMITS.DESCRIPTION_MAX): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const ends = [...cut.matchAll(/[.!?](?=\s)|[\u3002\uff01\uff1f]/g)];
  const last = ends.at(-1);
  if (last && last.index >= 40) return cut.slice(0, last.index + 1);
  const space = cut.slice(0, max - 1).lastIndexOf(' ');
  return `${cut.slice(0, space >= 40 ? space : max - 1).replace(/[\uD800-\uDBFF]$/, '').trimEnd()}\u2026`;
}

/** A document's plain name here: its path under the folder, without a leading
 *  `references/`, as one slug. Null when none is left. Pure. */
export function referenceName(rel: string): string | null {
  const m = /^(.*)\.(md|txt)$/i.exec(rel.replace(/^references\//i, ''));
  if (!m) return null;
  const stem = m[1].normalize('NFKD').replace(/\p{M}+/gu, '').toLowerCase().replace(/[^a-z0-9_]+/g, '-').replace(/^[-_]+|-+$/g, '').slice(0, 64);
  const name = `${stem}.${m[2].toLowerCase()}`;
  return SKILL_REFERENCE_NAME_RE.test(name) ? name : null;
}

/** The files below `folder` by path, never through a link, within the limits;
 *  `more`: there were more than are looked at. */
async function walk(folder: string, fsx: AsyncReadFs, stopped: () => void): Promise<{ files: string[]; links: string[]; more: boolean }> {
  const files: string[] = [];
  const links: string[] = [];
  let left: number = SKILL_LIBRARY_LIMITS.ENTRIES_MAX;
  let more = false;
  const into = async (rel: string, depth: number): Promise<void> => {
    stopped();
    if (left <= 0) { more = true; return; }
    let got: { list: fs.Dirent[]; more: boolean };
    try {
      got = await fsx.entries(path.join(folder, ...rel.split('/').filter(Boolean)), left);
    } catch {
      return;
    }
    left -= got.list.length;
    if (got.more) more = true;
    // A folder's own files before what is in its folders.
    for (const e of got.list.sort((a, b) => Number(a.isDirectory()) - Number(b.isDirectory()) || (a.name < b.name ? -1 : 1))) {
      if (e.name.startsWith('.') || e.name === 'node_modules' || e.name === '__pycache__') continue;
      const at = rel ? `${rel}/${e.name}` : e.name;
      if (e.isSymbolicLink()) links.push(at);
      else if (e.isFile()) files.push(at);
      else if (e.isDirectory()) {
        if (depth < SKILL_LIBRARY_LIMITS.DEPTH_MAX) await into(at, depth + 1);
        else more = true;
      }
    }
  };
  await into('', 0);
  // A folder over the limit is listed in any order: look for its SKILL.md.
  if (more && !files.some((f) => f.toLowerCase() === 'skill.md')) {
    try {
      if ((await fsx.lstatSync(path.join(folder, SKILL_FILE), { bigint: true })).isFile()) files.unshift(SKILL_FILE);
    } catch { /* there is none */ }
  }
  return { files, links, more };
}

/** The paths of files a text names (`scripts/run.py`, `docs/a.md`). Pure. */
function namedPaths(text: string): string[] {
  return [...new Set([...text.matchAll(/(?<![\w./:@-])(?:\.\/)?((?:[\w-]+\/)+[\w.-]+\.[a-z0-9]{1,6})(?![\w/])/gi)].map((m) => m[1]))];
}

const TOO_SLOW = 'It did not answer in time. It may be on a network drive or not downloaded yet. Copy it to this computer, then pick the copy.';
const STILL_STUCK = 'Two folders picked before still do not answer, so no other can be read now. Restart wmux, then pick a skill on this computer.';
/** Reads that passed their deadline and have not ended. Each keeps one of
 *  Node's four file threads: a second may, so that a copy can be read. */
let stuck = 0;
const STUCK_MAX = 2;

/** Read the SKILL.md or the skill folder at `picked` (a path of main's own
 *  dialog) as one wmux skill, or say why not. Runs nothing, and never holds
 *  up main: a place that does not answer is given up at the deadline. */
export async function readSkillSource(picked: string, opts: { fsx?: AsyncReadFs; deadlineMs?: number } = {}): Promise<{ ok: true; draft: DraftSkill } | { ok: false; error: string }> {
  if (stuck >= STUCK_MAX) return { ok: false, error: STILL_STUCK };
  let late = false;
  let timer: NodeJS.Timeout | undefined;
  const run = readSource(picked, opts.fsx ?? NODE_FS_ASYNC, () => { if (late) throw new Error('past its deadline'); })
    .catch((err: unknown): { ok: false; error: string } => {
      if (!late) console.warn(`[factory] a skill's folder was not read: ${String(err)}`);
      return { ok: false, error: 'It could not be read.' };
    });
  const deadline = new Promise<null>((done) => { timer = setTimeout(() => done(null), opts.deadlineMs ?? SKILL_LIBRARY_LIMITS.READ_MS); });
  const r = await Promise.race([run, deadline]);
  clearTimeout(timer);
  if (r) return r;
  late = true;
  stuck += 1;
  void run.finally(() => { stuck -= 1; });
  return { ok: false, error: TOO_SLOW };
}

async function readSource(picked: string, fsx: AsyncReadFs, stopped: () => void): Promise<{ ok: true; draft: DraftSkill } | { ok: false; error: string }> {
  const no = (error: string): { ok: false; error: string } => ({ ok: false, error });
  let folder: string;
  let single: string | null = null;
  try {
    const st = await fsx.lstatSync(picked, { bigint: true });
    if (st.isSymbolicLink()) return no('Pick the file or folder itself, not a link to it.');
    // The name as the disk has it: a dialog may give another Unicode form.
    const real = await fsx.realpath(picked);
    if (st.isFile()) single = path.basename(real);
    folder = single ? path.dirname(real) : real;
  } catch {
    return no('It could not be read.');
  }
  const found = single ? { files: [single], links: [], more: false } : await walk(folder, fsx, stopped);
  const main = single ?? found.files.find((f) => f === SKILL_FILE) ?? found.files.find((f) => f.toLowerCase() === 'skill.md');
  if (!main || !/\.md$/i.test(main)) return no(single ? 'Pick a SKILL.md file.' : 'There is no SKILL.md in this folder.');

  const statOf = async (rel: string): Promise<{ bytes: number; names: number }> => {
    try {
      const st = await fsx.lstatSync(path.join(folder, ...rel.split('/')), { bigint: true });
      return { bytes: Number(st.size), names: Number(st.nlink) };
    } catch {
      return { bytes: 0, names: 0 };
    }
  };
  const source = shown(path.basename(single ? picked : folder)) || (single ? 'file' : 'folder');
  const mainName = `"${shown(path.posix.basename(main))}"`;
  if (neverReadReason(main)) return no(`${mainName} is not read: its name says it may hold keys or logins. Rename it if it does not, then pick it again.`);
  const read = await readUnderAsync(folder, main, SKILL_LIMITS.BODY_MAX * 4, fsx);
  if (!read.ok && read.why === 'link') return no((await statOf(main)).names > 1
    ? `${mainName} has a second name elsewhere on this disk (a hard link), so it is not read. Make a copy of it and pick the copy.`
    : `${mainName} is a link or was replaced while it was read. Pick the file itself.`);
  if (!read.ok) return no(read.why === 'too-big' ? `SKILL.md is ${kb((await statOf(main)).bytes)}; at most ${kb(SKILL_LIMITS.BODY_MAX)} fits. Move parts of it into documents beside it, then pick it again.` : `${mainName} could not be read.`);
  if (notText(read.text)) return no(`${mainName} is not plain text (UTF-8), so it could not be read.`);

  let hidden = 0;
  // The count is of what goes: each such character leaves one place.
  const clean = (text: string): string => {
    const plain = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
    if (!hasHiddenText(plain)) return plain;
    const out = withoutHiddenText(plain);
    const kept = [...out];
    let i = 0;
    for (const c of plain) {
      if (kept[i] === c) i += 1;
      else {
        hidden += 1;
        if (c !== '\u00ad') i += 1;
      }
    }
    return out;
  };

  const base = path.basename(single ? path.dirname(folder + path.sep + main) : folder);
  const conv = convertSkill(base, clean(read.text));
  if (!conv.ok) return no(`This does not read as a skill: ${conv.why}.`);

  const leftOut: DraftSkill['leftOut'] = [];
  const leave = (file: string, why: SkillLeftOutWhy, bytes?: number): void => { leftOut.push({ file: shown(file), why, ...(bytes ? { bytes } : {}) }); };
  for (const l of found.links) leave(l, 'link');
  const references: SkillFiles['references'] = [];
  const renamed: DraftSkill['renamed'] = [];
  const from = new Map<string, string>();
  let license: string | undefined = typeof conv.fields.license === 'string' ? conv.fields.license : undefined;
  let total = 0;
  const texts = [{ name: SKILL_FILE, content: read.text }, { name: SKILL_FILE, content: conv.described }];
  for (const f of found.files) {
    stopped();
    if (f === main) continue;
    if (LICENSE_RE.test(path.posix.basename(f))) {
      const text = await readUnderAsync(folder, f, 4_000, fsx, { cut: true });
      if (text.ok) license ??= text.text.split('\n').map((l) => l.trim()).find(Boolean);
      leave(f, 'licence');
      continue;
    }
    if (!DOCUMENT_RE.test(f)) { leave(f, SCRIPT_RE.test(f) ? 'script' : 'kind'); continue; }
    if (neverReadReason(f)) { leave(f, 'never-read'); continue; }
    // A name with no plain letters (another script) gets a number.
    let name = referenceName(f);
    for (let n = 1; !name; n += 1) if (!from.has(`document-${n}.md`)) name = `document-${n}.md`;
    if (from.has(name)) { leave(f, 'same-name'); continue; }
    if (references.length >= SKILL_LIMITS.REFERENCES_MAX) { leave(f, 'too-many'); continue; }
    const r = await readUnderAsync(folder, f, SKILL_LIMITS.REFERENCE_MAX, fsx);
    if (!r.ok) { leave(f, r.why === 'too-big' ? 'too-big' : r.why === 'link' ? 'link' : 'unreadable', r.why === 'too-big' ? (await statOf(f)).bytes : undefined); continue; }
    if (notText(r.text)) { leave(f, 'unreadable'); continue; }
    const content = clean(r.text);
    const bytes = Buffer.byteLength(content, 'utf8');
    if (bytes > SKILL_LIMITS.REFERENCE_MAX || total + bytes > SKILL_LIMITS.REFERENCES_TOTAL_MAX) { leave(f, 'too-big', bytes); continue; }
    total += bytes;
    references.push({ name, content });
    texts.push({ name: f, content: r.text });
    from.set(name, f);
    if (f !== name && f !== `references/${name}`) renamed.push({ from: shown(f), to: name });
  }

  const given = typeof conv.fields.version === 'string' ? conv.fields.version : '';
  const version = SKILL_VERSION_RE.test(given) ? given : '1.0.0';
  const description = shortDescription(conv.described);
  // The text names a document by its old path; the bot asks by the new name.
  const names = renamed.length > 0 ? `\n\n## Names of the documents here\n\n${renamed.map((r) => `- ${r.from}: ${r.to}`).join('\n')}` : '';
  const files: SkillFiles = { content: skillText(conv.name, description, version, `${conv.body}${names}`), references };
  // A key refuses the whole skill, and the answer names the file only.
  if (license) texts.push({ name: 'the licence', content: license });
  // As it is, cleaned, and closed up: a hidden character may cut a key.
  const holdsKey = (x: string): boolean => redactStoredSecrets(x) !== x || scanBotText(x).some((f) => f.kind === 'secret');
  const key = texts.find((f) => [f.content, withoutHiddenText(f.content), f.content.replace(/\p{Default_Ignorable_Code_Point}/gu, '')].some(holdsKey));
  if (key) return no(`"${shown(key.name)}" holds something that looks like a key or a password. Take it out, then pick the skill again.`);
  const body = Buffer.byteLength(files.content, 'utf8');
  if (body > SKILL_LIMITS.BODY_MAX) return no(`SKILL.md is ${kb(body)}; at most ${kb(SKILL_LIMITS.BODY_MAX)} fits. Move parts of it into documents beside it, then pick it again.`);
  const checked = validateSkillProposal(conv.name, files.content, files.references);
  if (!checked.ok) return no(`This skill cannot be taken: ${checked.message}.`);

  const lines: DraftSkill['lines'] = [];
  const named = new Set<string>();
  const here = new Set([main, ...from.values(), ...references.flatMap((r) => [r.name, `references/${r.name}`])]);
  for (const f of [{ name: SKILL_FILE, content: checked.files.content }, ...checked.files.references]) {
    for (const x of scanBotText(f.content)) if (x.kind !== 'secret' && x.kind !== 'hidden-unicode') lines.push({ file: f.name, line: x.line, kind: x.kind });
    for (const p of namedPaths(f.content)) if (!here.has(p)) named.add(shown(p));
  }
  const max = SKILL_LIBRARY_LIMITS.LISTED_MAX;
  // Pictures and the like last: what is missed most is named first.
  leftOut.sort((a, b) => Number(a.why === 'kind') - Number(b.why === 'kind'));
  const over = (n: number): number => Math.max(0, n - max);
  const asks = conv.fields['allowed-tools'];
  const asked = Array.isArray(asks) ? asks.filter((x) => typeof x === 'string').join(', ') : typeof asks === 'string' ? asks : '';
  return {
    ok: true,
    draft: {
      name: conv.name, version, source, described: cut(conv.described, 4_000), description, files: checked.files,
      renamed, leftOut: leftOut.slice(0, max), named: [...named].slice(0, max), hidden, lines: lines.slice(0, max),
      more: { leftOut: over(leftOut.length), named: over(named.size), lines: over(lines.length) },
      ...(leftOut.some((x) => x.why === 'script') ? { scripts: true as const } : {}), ...(found.more ? { partly: true as const } : {}),
      dropped: conv.dropped.filter((k) => k !== 'version' && k !== 'license' && k !== 'allowed-tools').map((k) => shown(k, 40)).slice(0, max),
      ...(asked ? { asks: shown(asked, 300) } : {}),
      ...(license && shown(license) ? { license: shown(license) } : {}),
    },
  };
}

/** SKILL.md from its parts. Pure. */
function skillText(name: string, description: string, version: string, body: string): string {
  return `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\nversion: ${version}\n---\n\n${body}\n`;
}

/** The draft with the owner's own description. */
export function withDescription(d: DraftSkill, description: unknown, version: string = d.version): { ok: true; files: SkillFiles; hash: string; description: string } | { ok: false; error: string } {
  const text = typeof description === 'string' ? withoutHiddenText(description).replace(/\s+/g, ' ').replace(/-{3,}/g, '–').trim() : '';
  if (!text || text.length > SKILL_LIMITS.DESCRIPTION_MAX) return { ok: false, error: `Write one line of at most ${SKILL_LIMITS.DESCRIPTION_MAX} characters that says when to use the skill.` };
  const body = d.files.content.slice(d.files.content.indexOf('\n---\n\n') + '\n---\n\n'.length).replace(/\n$/, '');
  const checked = validateSkillProposal(d.name, skillText(d.name, text, version, body), d.files.references);
  return checked.ok ? { ok: true, files: checked.files, hash: skillHash(checked.files), description: text } : { ok: false, error: `This skill cannot be taken: ${checked.message}.` };
}

export interface LibrarySkill extends LibrarySkillView {
  hash: string;
  files: SkillFiles;
}

/** The skills the owner keeps. Main is the only writer. */
export class SkillLibrary {
  private readonly dir: string;
  private readonly all = new Map<string, LibrarySkill>();
  /** Files that were not taken: damaged, changed, or from a newer wmux. */
  unread = 0;

  constructor(private readonly opts: { wmuxDir: string; now?: () => number }) {
    this.dir = path.join(opts.wmuxDir, 'factory', 'skill-library');
    let names: string[] = [];
    try {
      names = fs.readdirSync(this.dir);
    } catch {
      return;
    }
    // A write cut short leaves the backup alone, which the reader takes.
    for (const n of new Set(names.map((x) => x.replace(/\.bak$/, '')))) {
      const id = n.endsWith('.json') ? n.slice(0, -5) : '';
      if (!LIBRARY_ID_RE.test(id)) continue;
      try {
        const s = readVersionedFile(path.join(this.dir, n), FILE_VERSION)?.skill as LibrarySkill | undefined;
        if (!s || s.id !== id || !SKILL_NAME_RE.test(s.name) || typeof s.version !== 'string' || typeof s.description !== 'string' || typeof s.source !== 'string' || !Number.isSafeInteger(s.addedAt)) { this.unread += 1; continue; }
        if (typeof s.files?.content !== 'string' || !Array.isArray(s.files.references) || skillHash(s.files) !== s.hash) { this.unread += 1; continue; }
        this.all.set(id, s);
      } catch {
        this.unread += 1;
        // One unreadable file loses that one only.
      }
    }
  }

  list(): LibrarySkillView[] {
    return [...this.all.values()].sort((a, b) => (a.name < b.name ? -1 : 1))
      .map((s) => ({ id: s.id, name: s.name, version: s.version, description: redactStoredSecrets(s.description), source: s.source, addedAt: s.addedAt, ...(s.license ? { license: s.license } : {}) }));
  }

  get(id: unknown): LibrarySkill | null {
    return typeof id === 'string' ? this.all.get(id) ?? null : null;
  }

  byName(name: string): LibrarySkill | null {
    return [...this.all.values()].find((s) => s.name === name) ?? null;
  }

  /** Keep a skill the owner read; one of the same name is replaced (each bot
   *  keeps the version it was given). */
  keep(d: DraftSkill, description: unknown): { ok: true; skill: LibrarySkillView } | { ok: false; error: string } {
    const had = this.byName(d.name);
    if (!had && this.all.size >= SKILL_LIBRARY_LIMITS.SKILLS_MAX) return { ok: false, error: `You keep ${this.all.size} skills already. Remove one first.` };
    let made = withDescription(d, description);
    if (!made.ok) return made;
    let version = d.version;
    // One version, one text: the same text keeps the version it is kept
    // under, and another one never goes back to a number used before.
    if (had && !skillVersionNewer(version, had.version)) {
      const same = withDescription(d, description, had.version);
      const [major, minor, patch] = had.version.split('.').map(Number);
      const next = `${major}.${minor}.${patch + 1}`;
      version = same.ok && same.hash === had.hash ? had.version : SKILL_VERSION_RE.test(next) ? next : version;
      made = withDescription(d, description, version);
      if (!made.ok) return made;
    }
    if (storedKeyIn(made.files)) return { ok: false, error: 'This skill holds the value of a key you stored, so it is not kept.' };
    const s: LibrarySkill = {
      id: had?.id ?? `skl-${randomBytes(9).toString('base64url')}`, name: d.name, version, description: made.description, source: d.source,
      addedAt: (this.opts.now ?? Date.now)(), ...(d.license ? { license: d.license } : {}), hash: made.hash, files: made.files,
    };
    const file = path.join(this.dir, `${s.id}.json`);
    try {
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      atomicWriteJSONSync(file, { version: FILE_VERSION, skill: s });
      fs.rmSync(`${file}.bak`, { force: true });
    } catch (err) {
      console.warn(`[factory] skill ${s.name} not kept: ${String(err)}`);
      return { ok: false, error: 'The skill could not be written.' };
    }
    this.all.set(s.id, s);
    return { ok: true, skill: this.list().find((x) => x.id === s.id) as LibrarySkillView };
  }

  remove(id: unknown): boolean {
    const s = this.get(id);
    if (!s) return false;
    try {
      const file = path.join(this.dir, `${s.id}.json`);
      fs.rmSync(file, { force: true });
      fs.rmSync(`${file}.bak`, { force: true });
    } catch {
      return false;
    }
    this.all.delete(s.id);
    return true;
  }
}

/** Skills read and not kept yet: each token for the window that asked, used
 *  once, gone after SKILL_LIBRARY_LIMITS.TOKEN_TTL_MS. */
export class SkillDrafts {
  private readonly held = new Map<string, { draft: DraftSkill; sender: number; expiresAt: number }>();
  constructor(private readonly now: () => number = Date.now) {}

  hold(draft: DraftSkill, sender: number): string {
    this.sweep();
    // One window looks at one at a time.
    for (const [k, h] of this.held) if (h.sender === sender) this.held.delete(k);
    const token = `skd-${randomBytes(18).toString('base64url')}`;
    this.held.set(token, { draft, sender, expiresAt: this.now() + SKILL_LIBRARY_LIMITS.TOKEN_TTL_MS });
    return token;
  }

  /** Kept until `drop`: a refused description may be written again. */
  get(token: unknown, sender: number): DraftSkill | null {
    this.sweep();
    const h = typeof token === 'string' ? this.held.get(token) : undefined;
    return h && h.sender === sender ? h.draft : null;
  }

  drop(token: string): void {
    this.held.delete(token);
  }

  private sweep(): void {
    const t = this.now();
    for (const [k, h] of this.held) if (h.expiresAt <= t) this.held.delete(k);
  }
}
