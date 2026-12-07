// Bring over a bot from OpenClaw or Hermes: discovery and reading on a
// fixture home (fixtures/botImportApps.sh), never the real one. The home
// is made under the plain tmpdir, which on macOS sits behind a link
// (/tmp → /private/tmp), as a user's home or app folder can.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { makeImportFixtures } from './fixtures/botImportApps';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { convertSkill, envRoot, findImportableBots, jobFrom, NODE_FS, readAppBot, readUnder, type ReadFs } from '../botImportApps';
import { addBotFromPackage } from '../botPackage';
import { parseSkillFrontmatter } from '../skillFrontmatter';
import { BOT_JOB_MAX } from '../../../shared/bot';

let home: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'wia-'));
  makeImportFixtures(home);
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

const find = () => findImportableBots({ home, env: {} }).bots;
const WIN = process.platform === 'win32';
/** A folder link: a junction on Windows (no privilege needed), a symlink elsewhere. */
const linkDir = (target: string, at: string): void => fs.symlinkSync(target, at, WIN ? 'junction' : 'dir');
/** `~` paths written with / for the expectation. */
const posix = (p: string): string => p.split(path.sep).join('/');
const KEY = 'ghp_0123456789abcdefghijklmnopqrstuvwxyzAB';

/** NODE_FS, recording every path opened. */
function recordingFs(): { fsx: ReadFs; opened: string[] } {
  const opened: string[] = [];
  return { opened, fsx: { ...NODE_FS, openSync: ((p: fs.PathLike, flags?: fs.OpenMode) => { opened.push(String(p)); return fs.openSync(p, flags ?? "r"); }) as typeof fs.openSync } };
}

describe('finding the bots', () => {
  it('finds OpenClaw agents and Hermes profiles, with a home behind a link', () => {
    const bots = find();
    expect(bots.map((b) => `${b.app}:${b.name}`)).toEqual(['openclaw:Molty', 'openclaw:Research desk', 'hermes:Hermes', 'hermes:Writer']);
    expect(bots.map((b) => posix(b.shownPath))).toEqual(['~/.openclaw/workspace', '~/.openclaw/workspace-research-desk', '~/.hermes', '~/.hermes/profiles/writer']);
  });

  it('skips an agent folder that is a link out of the app folder', () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'wia-out-'));
    try {
      fs.writeFileSync(path.join(outside, 'SOUL.md'), 'Outside.');
      fs.mkdirSync(path.join(home, '.openclaw', 'agents', 'linked'));
      linkDir(outside, path.join(home, '.openclaw', 'workspace-linked'));
      expect(find().map((b) => b.name)).not.toContain('Linked');
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('refuses an env root that is the filesystem root or home, and takes a real folder', () => {
    expect(envRoot('/', home, NODE_FS)).toBeNull();
    expect(envRoot(home, home, NODE_FS)).toBeNull();
    expect(envRoot('relative/dir', home, NODE_FS)).toBeNull();
    expect(envRoot(path.join(home, '.hermes'), home, NODE_FS)).toBe(fs.realpathSync.native(path.join(home, '.hermes')));
    // A refused env root is ignored: the default folders are looked at instead.
    expect(findImportableBots({ home, env: { OPENCLAW_STATE_DIR: '/' } }).bots.some((b) => b.app === 'openclaw')).toBe(true);
  });

  it('ignores a default app folder that leads to home itself', () => {
    fs.rmSync(path.join(home, '.hermes'), { recursive: true, force: true });
    linkDir(home, path.join(home, '.hermes'));
    fs.writeFileSync(path.join(home, 'SOUL.md'), 'Home is not a Hermes folder.');
    expect(find().filter((b) => b.app === 'hermes')).toEqual([]);
  });

  it('takes $HERMES_HOME of one profile as its root', () => {
    const bots = findImportableBots({ home, env: { HERMES_HOME: path.join(home, '.hermes', 'profiles', 'writer') } }).bots.filter((b) => b.app === 'hermes');
    expect(bots.map((b) => b.name)).toEqual(['Hermes', 'Writer']);
    expect(bots.every((b) => b.fromEnv === 'HERMES_HOME')).toBe(true);
  });

  it('marks a folder already brought over, and a Hermes profile a bot runs on', () => {
    const [molty] = find();
    const bots = [
      { id: 'bot-11111111', name: 'Molty', importedFrom: { app: 'openclaw', key: molty.key } },
      { id: 'bot-22222222', name: 'Editor', engine: { kind: 'acp', command: 'hermes', args: ['acp'], preset: 'hermes', mode: 'own', profile: 'writer' } },
    ] as never;
    const r = findImportableBots({ home, env: {} }, bots).bots;
    expect(r[0].importedAs).toEqual({ botId: 'bot-11111111', name: 'Molty' });
    expect(r[3].usedBy).toEqual({ botId: 'bot-22222222', name: 'Editor' });
  });
});

describe('reading one bot', () => {
  it('opens only the allow-list, and no canary reaches the bot or its preview', () => {
    const { fsx, opened } = recordingFs();
    for (const b of find()) {
      const r = readAppBot(b, () => true, fsx);
      expect(r.ok).toBe(true);
      expect(JSON.stringify(r)).not.toMatch(/CANARY/);
    }
    const never = /openclaw\.json|config\.yaml|[\\/]\.env$|[\\/]memory[\\/]|[\\/]memories[\\/]|[\\/]credentials[\\/]|[\\/]cron[\\/]|USER\.md/;
    expect(opened.filter((p) => never.test(p))).toEqual([]);
    expect(opened.length).toBeGreaterThan(0);
  });

  it('converts each skill, skips Hermes bundled ones, and lists the dropped front matter', () => {
    const [molty, , hermes] = find();
    const r = readAppBot(molty, () => true);
    expect(r.ok && r.doc.skills.map((s) => s.name)).toEqual(['weekly-digest']);
    expect(r.ok && r.preview.notIncluded).toContain('From the skill weekly-digest: metadata, tags (not used here)');
    const h = readAppBot(hermes, () => true);
    expect(h.ok && h.doc.skills.map((s) => s.name)).toEqual(['arxiv-scan']);
  });

  it('shows nothing from IDENTITY twice: its name line stays out of the job', () => {
    const [molty] = find();
    const r = readAppBot(molty, () => true);
    if (!r.ok) throw new Error(r.message);
    expect(r.preview.name).toBe('Molty');
    expect(r.doc.bot.job).not.toMatch(/Name:/);
    expect(r.doc.bot.job).toMatch(/Vibe:\*\* calm, precise/);
  });

  it('creates no schedule from job text with time words: the bot arrives with no trigger', () => {
    const [molty] = find();
    const r = readAppBot(molty, () => true);
    if (!r.ok) throw new Error(r.message);
    expect(r.doc.bot.job).toMatch(/each morning/);
    expect(r.doc.bot.triggers).toEqual([]);
    const create = vi.fn((input: Record<string, unknown>) => ({ ok: true as const, bot: { id: 'bot-33333333', workspaceId: 'ws-1', name: 'Molty', ...input } }));
    const added = addBotFromPackage({ create } as never, r.doc, 'ws-1', () => 0, () => true, () => undefined, { app: 'openclaw', key: 'a'.repeat(64) });
    expect(added).toMatchObject({ ok: true });
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][0]).toMatchObject({ enabled: false, triggers: [], importedFrom: { app: 'openclaw', key: 'a'.repeat(64) } });
    expect(create.mock.calls[0][0]).not.toHaveProperty('routines');
  });

  it('refuses a bot whose persona holds a key, even past where the job is cut', () => {
    const soul = path.join(home, '.hermes', 'SOUL.md');
    fs.writeFileSync(soul, `${'Careful words. '.repeat(Math.ceil(BOT_JOB_MAX / 10))}\n\n${KEY}\n`);
    expect(readAppBot(find()[2], () => true)).toMatchObject({ ok: false, code: 'refused' });
    expect(jobFrom([`${'a'.repeat(BOT_JOB_MAX + 10)}\n\n${KEY}`])).toEqual({ ok: false });
  });

  it('cuts a long job at a paragraph and says so', () => {
    const para = `${'Plain words here. '.repeat(40)}\n\n`;
    const r = jobFrom([para.repeat(6)]);
    expect(r.ok && r.shortened).toBe(true);
    expect(r.ok && (r.job?.length ?? 0) <= BOT_JOB_MAX).toBe(true);
    expect(r.ok && r.job?.endsWith('.')).toBe(true);
  });

  it('falls back to the folder name when IDENTITY gives a key as a name', () => {
    fs.writeFileSync(path.join(home, '.openclaw', 'workspace-research-desk', 'IDENTITY.md'), `Name: ${KEY}\n`);
    expect(find()[1].name).toBe('Research desk');
  });
});

describe('opening a file', () => {
  it.skipIf(WIN)('refuses a file that is a link', () => {
    const folder = fs.realpathSync.native(path.join(home, '.openclaw', 'workspace'));
    fs.symlinkSync(path.join(home, '.openclaw', 'openclaw.json'), path.join(folder, 'NOTES.md'));
    expect(readUnder(folder, 'NOTES.md', 1024)).toEqual({ ok: false, why: 'link' });
  });

  it('refuses a file under a folder that is a link (a junction on Windows)', () => {
    const folder = fs.realpathSync.native(path.join(home, '.openclaw', 'workspace'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'wia-out-'));
    try {
      fs.mkdirSync(path.join(outside, 'evil'));
      fs.writeFileSync(path.join(outside, 'evil', 'SKILL.md'), 'x');
      linkDir(path.join(outside, 'evil'), path.join(folder, 'skills', 'evil'));
      expect(readUnder(folder, 'skills/evil/SKILL.md', 1024)).toEqual({ ok: false, why: 'link' });
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('refuses .., never-read names, a folder, and a file over its size', () => {
    const folder = fs.realpathSync.native(path.join(home, '.openclaw', 'workspace'));
    expect(readUnder(folder, '../openclaw.json', 1024)).toEqual({ ok: false, why: 'never-read' });
    expect(readUnder(folder, '.env', 1024)).toEqual({ ok: false, why: 'never-read' });
    expect(readUnder(folder, 'memory/2026-12-01.md', 1024)).toEqual({ ok: false, why: 'never-read' });
    expect(readUnder(folder, 'skills', 1024)).toEqual({ ok: false, why: 'not-a-file' });
    expect(readUnder(folder, 'SOUL.md', 10)).toEqual({ ok: false, why: 'too-big' });
    expect(readUnder(folder, 'SOUL.md', 64 * 1024)).toMatchObject({ ok: true });
  });

  it('Windows: refuses a junction on the way (its real path differs before the open)', () => {
    const folder = 'C:\\Users\\u\\.openclaw\\workspace';
    const fsx: ReadFs = {
      ...NODE_FS,
      platform: 'win32',
      realpath: () => 'D:\\elsewhere\\SOUL.md',
      openSync: (() => { throw new Error('must not open'); }) as never,
    };
    expect(readUnder(folder, 'SOUL.md', 1024, fsx)).toEqual({ ok: false, why: 'link' });
  });

  it('Windows: refuses a file swapped for a link during the open (real path before and after differ)', () => {
    const folder = 'C:\\Users\\u\\.openclaw\\workspace';
    // The check compares what realpath returns with folder + rel as joined.
    const joined = path.join(folder, 'SOUL.md');
    let n = 0;
    const fsx: ReadFs = {
      ...NODE_FS,
      platform: 'win32',
      realpath: () => (n++ === 0 ? joined : 'D:\\elsewhere\\secret.txt'),
      lstatSync: (() => ({ isFile: () => true, isSymbolicLink: () => false, nlink: 1, ino: 1, dev: 1 })) as never,
      openSync: (() => 7) as never,
      fstatSync: (() => ({ isFile: () => true, ino: 1, dev: 1 })) as never,
      readSync: (() => { throw new Error('must not read'); }) as never,
      closeSync: () => undefined,
    };
    expect(readUnder(folder, 'SOUL.md', 1024, fsx)).toEqual({ ok: false, why: 'link' });
    expect(n).toBe(2);
  });

  it.skipIf(WIN)('POSIX opens with O_NOFOLLOW and O_NONBLOCK', () => {
    const flags: number[] = [];
    const base: ReadFs = { ...NODE_FS, openSync: ((p: fs.PathLike, f?: fs.OpenMode) => { flags.push(Number(f)); return fs.openSync(p, f ?? "r"); }) as typeof fs.openSync };
    const folder = fs.realpathSync.native(path.join(home, '.hermes'));
    readUnder(folder, 'SOUL.md', 64 * 1024, { ...base, platform: 'darwin' });
    expect(flags[0] & fs.constants.O_NOFOLLOW).toBe(fs.constants.O_NOFOLLOW);
    expect(flags[0] & fs.constants.O_NONBLOCK).toBe(fs.constants.O_NONBLOCK);
  });
});

describe('a hostile folder', () => {
  it.skipIf(WIN)('never blocks on a FIFO named like a file it reads, at list time or when picked', () => {
    const ws = path.join(home, '.openclaw', 'workspace');
    fs.rmSync(path.join(ws, 'IDENTITY.md'));
    execFileSync('mkfifo', [path.join(ws, 'IDENTITY.md')]);
    const started = Date.now();
    const bots = find();
    expect(bots[0].name).toBe('Main');
    const r = readAppBot(bots[0], () => true);
    expect(r).toMatchObject({ ok: false, code: 'refused' });
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('refuses a hard link to another file', () => {
    const folder = fs.realpathSync.native(path.join(home, '.openclaw', 'workspace'));
    fs.linkSync(path.join(home, '.openclaw', 'openclaw.json'), path.join(folder, 'AGENTS2.md'));
    expect(readUnder(folder, 'AGENTS2.md', 1024)).toEqual({ ok: false, why: 'link' });
  });

  it('reads a 16 KB hostile IDENTITY.md quickly, and an unfilled name gives none', () => {
    const ws = path.join(home, '.openclaw', 'workspace');
    fs.writeFileSync(path.join(ws, 'IDENTITY.md'), `${'\n'.repeat(16 * 1024 - 2)}*`);
    const started = Date.now();
    expect(find()[0].name).toBe('Main');
    expect(Date.now() - started).toBeLessThan(1000);
    fs.writeFileSync(path.join(ws, 'IDENTITY.md'), '- **Name:**\n  _(pick something you like)_\n- **Creature:** robot\n');
    expect(find()[0].name).toBe('Main');
  });

  it('cuts a persona file over its size instead of refusing the bot', () => {
    fs.writeFileSync(path.join(home, '.openclaw', 'workspace', 'AGENTS.md'), `${'Long guidance line. '.repeat(1000)}\n`);
    const r = readAppBot(find()[0], () => true);
    expect(r).toMatchObject({ ok: true, preview: { jobShortened: true } });
  });

  it('leaves out only the skill that holds a key, and counts the skills the app shipped', () => {
    const skill = path.join(home, '.hermes', 'skills', 'leaky');
    fs.mkdirSync(skill);
    fs.writeFileSync(path.join(skill, 'SKILL.md'), `---\nname: leaky\ndescription: d\n---\nUse ${KEY}\n`);
    const r = readAppBot(find()[2], () => true);
    if (!r.ok) throw new Error(r.message);
    expect(r.doc.skills.map((x) => x.name)).toEqual(['arxiv-scan']);
    expect(r.preview.droppedSkills).toContainEqual({ name: 'leaky', why: 'it holds a key' });
    expect(r.preview.notIncluded).toContain('1 skill that came with Hermes (Hermes has them already)');
    expect(JSON.stringify(r)).not.toContain(KEY);
  });
});

describe('converting a skill', () => {
  it('keeps a description with a run of hyphens readable, and takes a front matter that is not strict YAML', () => {
    const dashes = convertSkill('d', '---\nname: d\ndescription: before --- after\n---\nBody.\n');
    expect(dashes.ok && parseSkillFrontmatter(dashes.content)).toMatchObject({ ok: true });
    const loose = convertSkill('loose', '---\nname: loose\ndescription: Use when: the owner asks\nbad: [unclosed\n---\nBody.\n');
    expect(loose).toMatchObject({ ok: true, name: 'loose', unread: true });
    expect(loose.ok && parseSkillFrontmatter(loose.content)).toMatchObject({ ok: true, frontmatter: { description: 'Use when: the owner asks' } });
  });

  it('gives a slug name, version 1.0.0 and only the keys wmux reads', () => {
    const c = convertSkill('weekly-digest', '---\nname: Weekly Digest\ndescription: Sum up the week\nmetadata: {"x": 1}\n---\n\n# Weekly\n\nList them.\n');
    if (!c.ok) throw new Error(c.why);
    expect(c.name).toBe('weekly-digest');
    expect(c.dropped).toEqual(['metadata']);
    expect(parseSkillFrontmatter(c.content)).toMatchObject({ ok: true, frontmatter: { name: 'weekly-digest', version: '1.0.0', description: 'Sum up the week' } });
  });

  it('takes the first line as the description when there is no front matter', () => {
    const c = convertSkill('notes', '# Paper notes\n\nFive bullets.\n');
    expect(c.ok && parseSkillFrontmatter(c.content)).toMatchObject({ ok: true, frontmatter: { description: 'Paper notes' } });
  });
});
