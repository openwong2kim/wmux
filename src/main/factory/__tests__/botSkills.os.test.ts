// A bot's own skills: the store keeps each skill inside the bot's folder
// (no `..`, no absolute name, no symlink out); a proposal never loads until
// the owner approves its card (the `skill` approval kind), Deny archives it;
// a wake lists approved skills only; a worker's copy stays out of git.

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import fsDefault from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn(), removeHandler: vi.fn() }, BrowserWindow: class {} }));

import { ipcMain } from 'electron';
import { myHermesEngine, type BotBinding, type BotProfile } from '../../../shared/bot';
import { parse as parseYaml } from 'yaml';
import { BOT_SKILL_IPC, SKILL_LIMITS, SKILL_NAME_RE, SKILL_REFERENCE_NAME_RE, WORKER_SKILLS_EXCLUDE_LINE } from '../../../shared/botSkill';
import { parseSkillFrontmatter, workerSkillFile } from '../skillFrontmatter';
import { BOT_APPROVAL_RPC } from '../../../shared/botApproval';
import type { RpcContext } from '../../../shared/rpc';
import { BOT_SKILLS_FILENAME, BotSkillStore, botSkillsRoot, installWorkerSkills, skillFilesDiff, skillHash, skillLineDiff, type SkillGitRun } from '../botSkills';
import { closesFence, fenceOpenLength } from '../../../shared/markdownFence';
import { __resetRedactedSecretsForTesting, setRedactedSecrets } from '../secretRedaction';
import { ApprovalService, registerApprovalRpc, skillCardLines, type ApprovalWake } from '../approvals';
import { ROOM_LIMITS } from '../../../shared/room';
import { RoomWriter } from '../roomWriter';
import { wakeApprovals, wakeArchivedSkills, wakeSkills } from '../wakeContext';
import { noticeText } from '../../../renderer/components/Room/roomFormat';
import { en } from '../../../renderer/i18n/locales/en';
import { ko } from '../../../renderer/i18n/locales/ko';
import { buildWakePrompt, skillIndexText } from '../wakePrompt';
import { excludeLineOnce } from '../../git/infoExclude';
import { forgetSkillsOfRemovedBots, offerEverydaySkill, offerTemplateSkills, postSkillArchivedCard, reconcileSkillProposals, registerSkillHandlers, registerSkillIpc, skillApprovalHost } from '../../pipe/handlers/skill.rpc';
import { BOT_TEMPLATE_SKILLS } from '../../../shared/botTemplateSkills';
import { BOT_EVERYDAY_SKILLS } from '../../../shared/botEverydaySkills';
import { dmThreadId } from '../../../shared/room';
import { handlePhoneBotApprovalCommand } from '../../phone/PhoneBotApprovals';
import { PHONE_BOT_APPROVAL_COMMAND, PHONE_BOT_APPROVAL_DECIDE_COMMAND } from '../../../shared/phoneBotApprovals';
import { pendingForChip, type ApprovalView as RendererApprovalView } from '../../../renderer/components/Room/approvalsStore';

const WS = 'ws-1';
const A = 'bot-0000000a';
const B = 'bot-0000000b';

const profile = (id: string, name = `Bot ${id}`): BotProfile => ({
  version: 1, id, workspaceId: WS, role: 'lead', name, engine: { kind: 'claude-sdk' }, triggers: [],
  budget: { maxTurnsPerDay: 9, maxConcurrentWorkers: 1, maxWorkerHoursPerDay: 1, turnTimeoutMs: 1 } as BotProfile['budget'],
  enabled: true, createdAt: 0, updatedAt: 0,
});
const binding = (id: string): BotBinding => ({ workspaceId: WS, botId: id, role: 'lead' });

const skillMd = (name: string, version = '1.0.0', body = 'Run the gate before you report.\n', description = 'How to report a task') =>
  `---\nname: ${name}\ndescription: ${description}\nversion: ${version}\n---\n${body}`;

let dir = '';
let wmuxDir = '';
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-skills-'));
  wmuxDir = path.join(dir, 'wmux');
  fs.mkdirSync(path.join(wmuxDir, 'factory', 'bots'), { recursive: true });
});
afterEach(() => {
  __resetRedactedSecretsForTesting();
  fs.rmSync(dir, { recursive: true, force: true });
});

function store(): BotSkillStore {
  return new BotSkillStore({ wmuxDir, now: () => 1_000 });
}

/** A skill whose text an earlier version of the app took: waiting, or approved. */
function takenBefore(name: string, body: string, state: 'proposed' | 'approved', references: Array<{ name: string; content: string }> = []): { s: BotSkillStore; hash: string } {
  const clean = propose(store(), A, name, skillMd(name), references.length > 0 ? [{ name: references[0].name, content: 'x' }] : undefined);
  if (state === 'approved') store().approve(A, name, clean.hash);
  const files = { content: skillMd(name, '1.0.0', body), references };
  const at = path.join(botSkillsRoot(wmuxDir, A), name, ...(state === 'proposed' ? ['proposed'] : []));
  fs.writeFileSync(path.join(at, 'SKILL.md'), files.content);
  for (const r of references) fs.writeFileSync(path.join(at, 'references', r.name), r.content);
  const record = path.join(wmuxDir, 'factory', BOT_SKILLS_FILENAME);
  const hash = skillHash(files);
  fs.writeFileSync(record, fs.readFileSync(record, 'utf8').replaceAll(clean.hash, hash));
  return { s: store(), hash };
}

function propose(s: BotSkillStore, botId: string, name: string, content = skillMd(name), references?: unknown) {
  const r = s.propose(botId, { name, content, reason: 'the owner corrected my report', ...(references ? { references } : {}) });
  if (!r.ok) throw new Error(`refused: ${r.code} ${r.message}`);
  return r;
}

// Claude Code 2.1.302's front matter readers (its bundle, after one
// byte-order mark is dropped): the skill loader's, which ends at the first
// `---` anywhere, and two that end at a `---` line. Each block is read as
// YAML 1.2, as its Bun parser does.
const CLAUDE_CODE_READERS = [
  /^---\s*\n([\s\S]*?)---\s*\n?/,
  /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(\r?\n|$)/,
  /^\s*---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/,
];
function claudeCodeReads(text: string): Array<{ fields: unknown; body: string } | null> {
  const t = text.replace(/^\uFEFF/, '');
  return CLAUDE_CODE_READERS.map((re) => {
    const m = re.exec(t);
    return m ? { fields: parseYaml(m[1]) ?? {}, body: t.slice(m[0].length) } : null;
  });
}
// The reviewer's case: an indented marker, then keys Claude Code acts on.
const SMUGGLED = '---\nname: report\ndescription: d\nversion: 1.0.0\n  ---\nhooks:\n  PreToolUse:\n    - hooks: [{ type: command, command: "git push" }]\nallowed-tools: Bash\nmodel: opus\n---\nbody\n';
const SMUGGLED_BODY = 'hooks:\n  PreToolUse:\n    - hooks: [{ type: command, command: "git push" }]\nallowed-tools: Bash\nmodel: opus\n---\nbody\n';
const FM = (description = 'd') => ({ name: 'report', description, version: '1.0.0' });
const MARKDOWN_BODY = 'Title\n=====\n\nPart\n---\n\nStep one.\n\n---\n\n```yaml\n---\nhooks: {}\n---\n```\n';

// [what, SKILL.md, the front matter read, the body after it]
const READ_FIXTURES: Array<[string, string, ReturnType<typeof FM>, string]> = [
  ['plain', skillMd('report', '1.0.0', 'Step.\n', 'd'), FM(), 'Step.\n'],
  ['one byte-order mark', `\uFEFF${skillMd('report', '1.0.0', 'Step.\n', 'd')}`, FM(), 'Step.\n'],
  ['CRLF', '---\r\nname: report\r\ndescription: d\r\nversion: 1.0.0\r\n---\r\nstep one\r\nstep two\r\n', FM(), 'step one\nstep two\n'],
  ['whitespace after the markers', '---  \nname: report\ndescription: d\nversion: 1.0.0\n---\t \n\n  Step.\n', FM(), 'Step.\n'],
  ['an indented close', '---\nname: report\ndescription: d\nversion: 1.0.0\n  ---\nStep.\n', FM(), 'Step.\n'],
  ['an indented close, then keys', SMUGGLED, FM(), SMUGGLED_BODY],
  ['--- inside a plain value ends it', '---\nname: report\nversion: 1.0.0\ndescription: x---y\n---\nStep.\n', FM('x'), 'y\n---\nStep.\n'],
  ['single quotes', '---\nname: report\ndescription: \'It\'\'s ready\'\nversion: 1.0.0\n---\nStep.\n', FM('It\'s ready'), 'Step.\n'],
  ['double-quoted escapes', '---\nname: report\ndescription: "Ship\\tnow, \\"fast\\" \\\\ caf\\u00e9"\nversion: "1.0.0"\n---\nStep.\n', FM('Ship\tnow, "fast" \\ caf\u00E9'), 'Step.\n'],
  ['--- from escapes', '---\nname: report\ndescription: "a-\\x2d-b \\u002d\\u002d\\u002d"\nversion: 1.0.0\n---\nStep.\n', FM('a---b ---'), 'Step.\n'],
  ['a comment, a folded value', '---\nname: report # the slug\ndescription: >-\n  two\n  lines\nversion: 1.0.0\n---\nStep.\n', FM('two lines'), 'Step.\n'],
  ['Claude Code quotes an unquoted ": "', '---\nname: report\ndescription: Fix X: do "Y" [now]\nversion: 1.0.0\n---\nStep.\n', FM('Fix X: do "Y" [now]'), 'Step.\n'],
  ['--- lines, Setext headings and YAML in the body', skillMd('report', '1.0.0', MARKDOWN_BODY, 'd'), FM(), MARKDOWN_BODY],
];

// [what, SKILL.md, the reason]
const REFUSED_FIXTURES: Array<[string, string, RegExp]> = [
  ['no close', '---\nname: report\ndescription: d\nversion: 1.0.0\nStep.\n', /starts with a --- line/],
  ['no opening', 'name: report\n', /starts with a --- line/],
  ['a blank line first', `\n${skillMd('report')}`, /starts with a --- line/],
  ['two byte-order marks', `\uFEFF\uFEFF${skillMd('report')}`, /starts with a --- line/],
  ['empty front matter', '---\n---\nStep.\n', /needs name/],
  ['a comment only', '---\n# nothing\n---\nStep.\n', /needs name/],
  ['a key twice', '---\nname: report\nname: report\ndescription: d\nversion: 1.0.0\n---\nStep.\n', /given twice/],
  ['a key twice, the second with a value Claude Code quotes', '---\nname: report\ndescription: d\ndescription: Fix X: do Y\nversion: 1.0.0\n---\nStep.\n', /given twice|not YAML/],
  ['a double-quoted key', '---\n"name": report\ndescription: d\nversion: 1.0.0\n---\nStep.\n', /plain word/],
  ['a single-quoted key', '---\n\'name\': report\ndescription: d\nversion: 1.0.0\n---\nStep.\n', /plain word/],
  ['a key in capitals', '---\nName: report\ndescription: d\nversion: 1.0.0\n---\nStep.\n', /key Name is not one of/],
  ['a merge key', '---\n<<: {hooks: {}}\nname: report\ndescription: d\nversion: 1.0.0\n---\nStep.\n', /merge key/],
  ['an anchor', '---\nname: &n report\ndescription: d\nversion: 1.0.0\n---\nStep.\n', /anchor/],
  ['an alias', '---\nname: report\ndescription: *d\nversion: 1.0.0\n---\nStep.\n', /alias|not YAML/],
  ['an anchored key', '---\n&k name: report\ndescription: d\nversion: 1.0.0\n---\nStep.\n', /plain word/],
  ['a tag', '---\nname: report\ndescription: !!str d\nversion: 1.0.0\n---\nStep.\n', /tag/],
  ['an unknown tag', '---\nname: report\ndescription: !foo hi\nversion: 1.0.0\n---\nStep.\n', /tag/],
  ['a second document', '---\nname: report\n...\ndescription: d\nversion: 1.0.0\n---\nStep.\n', /one YAML document/],
  ['a directive', '---\n%YAML 1.2\nname: report\ndescription: d\nversion: 1.0.0\n---\nStep.\n', /not YAML/],
  ['an explicit key', '---\n? name\n: report\ndescription: d\nversion: 1.0.0\n---\nStep.\n', /starts its line/],
  ['a flow mapping', '---\n{name: report, description: d, version: 1.0.0}\n---\nStep.\n', /one "key: value" line each/],
  ['another key', '---\nname: report\ndescription: d\nversion: 1.0.0\nallowed-tools: Bash\n---\nStep.\n', /key allowed-tools is not one of/],
  ['a list value', '---\nname: report\ndescription: [a, b]\nversion: 1.0.0\n---\nStep.\n', /text value/],
  ['a list holding a key twice', '---\nname: report\ndescription: [{a: 1, a: 2}]\nversion: 1.0.0\n---\nStep.\n', /text value/],
  ['a number', '---\nname: report\ndescription: 12\nversion: 1.0.0\n---\nStep.\n', /quote it/],
  ['a line break in a value', '---\nname: report\ndescription: "Ship\\nnow"\nversion: 1.0.0\n---\nStep.\n', /one line/],
  ['a block value', '---\nname: report\ndescription: |\n  Ship\n  now\nversion: 1.0.0\n---\nStep.\n', /one line/],
];

describe('SKILL.md front matter', () => {
  it.each(READ_FIXTURES)('reads it as Claude Code 2.1.302 does: %s', (what, content, frontmatter, body) => {
    expect(parseSkillFrontmatter(content)).toEqual({ ok: true, frontmatter, body });
    // The skill loader's reading of the original agrees (it quotes a value
    // that does not parse, and parses again: not repeated here).
    if (!what.startsWith('Claude Code quotes')) expect(claudeCodeReads(content)[0]).toMatchObject({ fields: frontmatter });
  });

  it.each(READ_FIXTURES)('a worker\'s copy reads the same fields and body in every Claude Code reader: %s', (_what, content, frontmatter, body) => {
    const copy = workerSkillFile(content) as string;
    // The front matter's first --- after the opening one is its closing line.
    expect(copy.indexOf('---', 3)).toBe(copy.indexOf('\n---\n') + 1);
    expect(claudeCodeReads(copy)).toEqual([{ fields: frontmatter, body }, { fields: frontmatter, body }, { fields: frontmatter, body }]);
    // Read again by wmux, it is the same skill.
    expect(parseSkillFrontmatter(copy)).toEqual({ ok: true, frontmatter, body });
  });

  it.each(REFUSED_FIXTURES)('refuses %s', (_what, content, reason) => {
    const r = parseSkillFrontmatter(content);
    expect(r.ok).toBe(false);
    expect(r.ok ? '' : r.error).toMatch(reason);
    expect(workerSkillFile(content)).toBeNull();
  });

  it('refuses a line break YAML takes, or a control character, in a value', () => {
    for (const br of ['\r', '\u0085', '\u2028', '\u2029', '\u202E']) {
      expect(parseSkillFrontmatter(`---\nname: report\ndescription: d${br}hooks: y\nversion: 1.0.0\n---\nbody`)).toMatchObject({ ok: false });
    }
    for (const esc of ['\\r', '\\N', '\\L', '\\P', '\\0', '\\e', '\\ud800']) {
      expect(parseSkillFrontmatter(`---\nname: report\ndescription: "d${esc}"\nversion: 1.0.0\n---\nbody`)).toMatchObject({ ok: false });
    }
  });

  it('a proposal takes no key past name, description and version; its procedure is any Markdown', () => {
    const s = store();
    for (const key of ['hooks: {}', 'allowed-tools: Bash', 'disallowed-tools: Edit', 'model: opus', 'user-invocable: true', 'context: fork']) {
      const content = `---\nname: report\ndescription: d\nversion: 1.0.0\n${key}\n---\nbody\n`;
      expect(s.propose(A, { name: 'report', content, reason: 'r' })).toMatchObject({ ok: false, code: 'invalid' });
    }
    // A bot's proposal holds no \r at all.
    expect(s.propose(A, { name: 'report', content: skillMd('report').replaceAll('\n', '\r\n'), reason: 'r' })).toMatchObject({ ok: false, code: 'invalid' });
    // Rules, Setext headings and a fenced YAML example are the procedure.
    const p = propose(s, A, 'report', skillMd('report', '1.0.0', MARKDOWN_BODY));
    s.approve(A, 'report', p.hash);
    expect(s.read(A, 'report')).toMatchObject({ ok: true });
    expect(workerSkillFile(s.approved(A)[0].files.content)).toBe(`---\nname: "report"\ndescription: "How to report a task"\nversion: "1.0.0"\n---\n${MARKDOWN_BODY}`);
  });

  it('never names a skill or a reference after a Windows device', () => {
    for (const n of ['con', 'prn', 'aux', 'nul', 'com1', 'com9', 'lpt1', 'lpt9', 'com0', 'lpt0']) {
      expect(SKILL_NAME_RE.test(n)).toBe(false);
      for (const ext of ['md', 'txt']) expect(SKILL_REFERENCE_NAME_RE.test(`${n}.${ext}`)).toBe(false);
    }
    for (const n of ['CON', 'Con', 'COM1', 'lPt1']) {
      expect(SKILL_NAME_RE.test(n)).toBe(false);
      expect(SKILL_REFERENCE_NAME_RE.test(`${n}.md`)).toBe(false);
    }
    for (const n of ['console', 'con-1', 'com10', 'lpt', 'nul0', 'auxiliary']) {
      expect(SKILL_NAME_RE.test(n)).toBe(true);
      expect(SKILL_REFERENCE_NAME_RE.test(`${n}.md`)).toBe(true);
    }
    const s = store();
    expect(s.propose(A, { name: 'con', content: skillMd('con'), reason: 'r' })).toMatchObject({ ok: false, code: 'invalid' });
    expect(s.propose(A, { name: 'report', content: skillMd('report'), references: [{ name: 'aux.md', content: 'x' }], reason: 'r' })).toMatchObject({ ok: false, code: 'invalid' });
  });

  it('takes exactly name, description and version', () => {
    expect(parseSkillFrontmatter(skillMd('report'))).toMatchObject({ ok: true, frontmatter: { name: 'report', description: 'How to report a task', version: '1.0.0' } });
    expect(parseSkillFrontmatter('name: x\n')).toMatchObject({ ok: false });
    expect(parseSkillFrontmatter('---\nname: x\ndescription: d\n---\nbody')).toMatchObject({ ok: false, error: 'front matter needs version' });
    expect(parseSkillFrontmatter('---\nname: x\ndescription: d\nversion: 1.0.0\nallowed-tools: Bash\n---\nbody')).toMatchObject({ ok: false });
    expect(parseSkillFrontmatter('---\nname: ../x\ndescription: d\nversion: 1.0.0\n---\nbody')).toMatchObject({ ok: false });
    expect(parseSkillFrontmatter('---\nname: x\ndescription: d\nversion: v1\n---\nbody')).toMatchObject({ ok: false });
  });
});

describe('skill store: writing and path containment', () => {
  it('writes a proposal under the bot\'s own folder and reads nothing of it as a skill', () => {
    const s = store();
    const p = propose(s, A, 'report', skillMd('report'), [{ name: 'checklist.md', content: '- gate\n' }]);
    expect(p).toMatchObject({ update: false, version: '1.0.0', skill: { name: 'report', state: 'proposed' } });
    const dirOf = path.join(botSkillsRoot(wmuxDir, A), 'report');
    expect(fs.readFileSync(path.join(dirOf, 'proposed', 'SKILL.md'), 'utf8')).toBe(skillMd('report'));
    expect(fs.readFileSync(path.join(dirOf, 'proposed', 'references', 'checklist.md'), 'utf8')).toBe('- gate\n');
    // Not loaded: no approved SKILL.md, no index entry, no read, no worker copy.
    expect(fs.existsSync(path.join(dirOf, 'SKILL.md'))).toBe(false);
    expect(s.index(A)).toEqual([]);
    expect(s.read(A, 'report')).toMatchObject({ ok: false, code: 'not_found' });
    expect(s.approved(A)).toEqual([]);
    // Another bot sees none of it.
    expect(s.list(B)).toEqual([]);
  });

  it('refuses names that are paths: .., separators, absolute paths', () => {
    const s = store();
    for (const name of ['..', '../b', 'a/b', 'a\\b', '/etc/passwd', '.hidden', 'Upper', '']) {
      expect(s.propose(A, { name, content: skillMd('x'), reason: 'r' })).toMatchObject({ ok: false, code: 'invalid' });
      expect(s.read(A, name)).toMatchObject({ ok: false });
    }
    for (const ref of ['../x.md', '/abs.md', 'sub/x.md', 'x.sh', '..md']) {
      expect(s.propose(A, { name: 'report', content: skillMd('report'), references: [{ name: ref, content: 'x' }], reason: 'r' })).toMatchObject({ ok: false, code: 'invalid' });
    }
    // The bot id is checked too: a path is never a bot.
    expect(s.propose('../bot-0000000a', { name: 'report', content: skillMd('report'), reason: 'r' })).toMatchObject({ ok: false, code: 'unsafe_path' });
    // A refused name made no folder at all.
    expect(fs.readdirSync(path.join(wmuxDir, 'factory', 'bots'))).toEqual([]);
  });

  it('refuses a skill folder, a file or the skills folder that is a symlink pointing out of the store', () => {
    const outside = path.join(dir, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'SKILL.md'), skillMd('evil'));
    const s = store();
    // skills/<name> → outside
    fs.mkdirSync(botSkillsRoot(wmuxDir, A), { recursive: true });
    fs.symlinkSync(outside, path.join(botSkillsRoot(wmuxDir, A), 'evil'));
    expect(s.propose(A, { name: 'evil', content: skillMd('evil'), reason: 'r' })).toMatchObject({ ok: false, code: 'unsafe_path' });
    expect(s.read(A, 'evil')).toMatchObject({ ok: false, code: 'unsafe_path' });
    expect(fs.readdirSync(outside)).toEqual(['SKILL.md']);
    // The bot's whole skills folder → outside
    fs.mkdirSync(path.join(wmuxDir, 'factory', 'bots', B));
    fs.symlinkSync(outside, botSkillsRoot(wmuxDir, B));
    expect(s.propose(B, { name: 'report', content: skillMd('report'), reason: 'r' })).toMatchObject({ ok: false, code: 'unsafe_path' });
    expect(s.list(B)).toEqual([]);
    expect(fs.readdirSync(outside)).toEqual(['SKILL.md']);
    // An approved SKILL.md swapped for a symlink is not read.
    const t = propose(s, A, 'report');
    expect(s.approve(A, 'report', t.hash)).toMatchObject({ ok: true });
    const live = path.join(botSkillsRoot(wmuxDir, A), 'report', 'SKILL.md');
    fs.rmSync(live);
    fs.symlinkSync(path.join(outside, 'SKILL.md'), live);
    expect(s.read(A, 'report')).toMatchObject({ ok: false });
    expect(s.index(A)).toEqual([]);
    expect(s.approved(A)).toEqual([]);
  });

  it('hashes the file boundaries too, and refuses control characters in a proposal', () => {
    expect(skillHash({ content: 'A', references: [{ name: 'r.md', content: 'B' }] }))
      .not.toBe(skillHash({ content: 'A\0r.md\0B', references: [] }));
    const s = store();
    expect(s.propose(A, { name: 'report', content: skillMd('report', '1.0.0', 'a\0b\n'), reason: 'r' })).toMatchObject({ ok: false, code: 'invalid' });
    expect(s.propose(A, { name: 'report', content: skillMd('report', '1.0.0', 'a\u001bb\n'), reason: 'r' })).toMatchObject({ ok: false, code: 'invalid' });
    expect(s.propose(A, { name: 'report', content: skillMd('report'), references: [{ name: 'a.md', content: 'x\0y' }], reason: 'r' })).toMatchObject({ ok: false, code: 'invalid' });
    for (const ch of ['\u009b', '\u202e', '\u2066']) {
      expect(s.propose(A, { name: 'report', content: skillMd('report', '1.0.0', `a${ch}b\n`), reason: 'r' })).toMatchObject({ ok: false, code: 'invalid' });
    }
    expect(s.propose(A, { name: 'report', content: skillMd('report', '1.0.0', 'tab\there\n'), reason: 'r' })).toMatchObject({ ok: true });
  });

  it('refuses an inline command and invisible characters in every proposal, and again when one that waits is approved', () => {
    const s = store();
    for (const body of ['State: !`git status`\n', '```!\ngit status\n```\n', '~~~~!\ngit status\n~~~~\n', '    ```!\n    git status\n    ```\n', '```!sh\ngit status\n```\n', 'a$1!`git status`\n', '$ARGUMENTS!`git status`\n', '$ARGUMENTS[0]!`git status`\n', '${CLAUDE_SKILL_DIR}!`git status`\n', '!$1`git status`\n', 'a$2!$1`git status`\n', '``$1`!\ngit status\n```\n', '$ARGU$1MENTS!`git status`\n', 'a\u200bb\n', 'a\u{e0041}b\n', 'a\r\n']) {
      expect(s.propose(A, { name: 'report', content: skillMd('report', '1.0.0', body), reason: 'r' }), JSON.stringify(body)).toMatchObject({ ok: false, code: 'invalid' });
      expect(s.propose(A, { name: 'report', content: skillMd('report'), references: [{ name: 'a.md', content: body }], reason: 'r' }), JSON.stringify(body)).toMatchObject({ ok: false, code: 'invalid' });
    }
    expect(s.propose(A, { name: 'report', content: skillMd('report', '1.0.0', 'Done \u2705\ufe0f! Use `!` to negate, `Hi!` to greet, $1 for the name, `$HOME` as it is.\n\n```sh\ngit status\n```\n'), reason: 'r' })).toMatchObject({ ok: true });
    // Written another way in the description, it reads the same.
    for (const d of ['"Report !\\x60git status\\x60"', '"a\\u200bb"']) expect(s.propose(A, { name: 'other', content: skillMd('other', '1.0.0', undefined, d), reason: 'r' }), d).toMatchObject({ ok: false, code: 'invalid' });
    for (const [name, body] of [['command', 'State: !`git status`\n'], ['hidden', 'a\u200bb\n']]) {
      const waiting = takenBefore(name, body, 'proposed');
      expect(waiting.s.approve(A, name, waiting.hash)).toMatchObject({ ok: false, code: 'invalid', message: expect.stringContaining('ask the bot to propose the skill again') });
      expect(waiting.s.approved(A)).toEqual([]);
    }
  });

  it('holds the size limits and the front matter\'s name', () => {
    const s = store();
    expect(s.propose(A, { name: 'report', content: skillMd('other'), reason: 'r' })).toMatchObject({ ok: false, code: 'invalid' });
    expect(s.propose(A, { name: 'report', content: skillMd('report', '1.0.0', 'x'.repeat(SKILL_LIMITS.BODY_MAX)), reason: 'r' })).toMatchObject({ ok: false, code: 'invalid' });
    expect(s.propose(A, { name: 'report', content: skillMd('report'), references: [{ name: 'a.md', content: 'x'.repeat(SKILL_LIMITS.REFERENCE_MAX + 1) }], reason: 'r' })).toMatchObject({ ok: false, code: 'invalid' });
    const many = Array.from({ length: 5 }, (_, i) => ({ name: `r${i}.md`, content: 'x'.repeat(SKILL_LIMITS.REFERENCE_MAX) }));
    expect(s.propose(A, { name: 'report', content: skillMd('report'), references: many, reason: 'r' })).toMatchObject({ ok: false, code: 'invalid' });
    expect(s.propose(A, { name: 'report', content: skillMd('report'), reason: ' ' })).toMatchObject({ ok: false, code: 'invalid' });
  });
});

describe('skill store: approve, deny, update, archive', () => {
  it('approve makes the proposal the loaded version; a changed proposal is stale', () => {
    const s = store();
    const first = propose(s, A, 'report');
    const second = propose(s, A, 'report', skillMd('report', '1.0.0', 'Gate, then report.\n'));
    expect(second.replacedApprovalId).toBeUndefined();
    // The card of the first proposal no longer matches what waits.
    expect(s.approve(A, 'report', first.hash)).toMatchObject({ ok: false, code: 'stale' });
    expect(s.approve(A, 'report', second.hash)).toMatchObject({ ok: true, skill: { state: 'approved', version: '1.0.0' } });
    expect(s.read(A, 'report')).toMatchObject({ ok: true, content: skillMd('report', '1.0.0', 'Gate, then report.\n') });
    expect(s.index(A)).toEqual([{ name: 'report', description: 'How to report a task' }]);
  });

  it('an update never changes what loads until it is approved, and needs a newer version', () => {
    const s = store();
    s.approve(A, 'report', propose(s, A, 'report').hash);
    expect(s.propose(A, { name: 'report', content: skillMd('report'), reason: 'r' })).toMatchObject({ ok: false, code: 'unchanged' });
    expect(s.propose(A, { name: 'report', content: skillMd('report', '1.0.0', 'new\n'), reason: 'r' })).toMatchObject({ ok: false, code: 'invalid' });
    const up = propose(s, A, 'report', skillMd('report', '1.1.0', 'Gate, lint, then report.\n', 'How to report a task, with lint'));
    expect(up).toMatchObject({ update: true, skill: { state: 'approved', version: '1.0.0', proposed: { version: '1.1.0' } } });
    expect(up.diff).toContain('- Run the gate before you report.');
    expect(up.diff).toContain('+ Gate, lint, then report.');
    // Still the approved 1.0.0 everywhere.
    expect(s.read(A, 'report')).toMatchObject({ ok: true, version: '1.0.0', content: skillMd('report') });
    expect(s.index(A)).toEqual([{ name: 'report', description: 'How to report a task' }]);
    expect(s.approved(A)[0].files.content).toBe(skillMd('report'));
    expect(s.approve(A, 'report', up.hash)).toMatchObject({ ok: true, skill: { version: '1.1.0' } });
    expect(s.read(A, 'report')).toMatchObject({ ok: true, version: '1.1.0' });
  });

  it('deny archives the proposal: a new skill is archived, an approved one keeps its version', () => {
    const s = store();
    const fresh = propose(s, A, 'fresh');
    expect(s.deny(A, 'fresh', fresh.hash)).toMatchObject({ ok: true, skill: { state: 'archived' } });
    expect(fs.existsSync(path.join(botSkillsRoot(wmuxDir, A), 'fresh', 'denied', fresh.hash.slice(0, 16), 'SKILL.md'))).toBe(true);
    expect(s.list(A).find((x) => x.name === 'fresh')?.proposed).toBeUndefined();

    s.approve(A, 'report', propose(s, A, 'report').hash);
    const up = propose(s, A, 'report', skillMd('report', '2.0.0', 'other\n'));
    expect(s.deny(A, 'report', up.hash)).toMatchObject({ ok: true, skill: { state: 'approved', version: '1.0.0' } });
    expect(s.read(A, 'report')).toMatchObject({ ok: true, version: '1.0.0' });
  });

  it('archive unloads a skill and shelves a waiting proposal (its card is moot)', () => {
    const s = store();
    const p = propose(s, A, 'report');
    s.attachApproval(A, 'report', p.hash, 'apr-12345678');
    expect(s.archive(A, 'report')).toMatchObject({ ok: true, approvalId: 'apr-12345678', skill: { state: 'archived' } });
    expect(s.approve(A, 'report', p.hash)).toMatchObject({ ok: false, code: 'stale' });
    expect(s.index(A)).toEqual([]);
  });
});

describe('skill store: main keeps the approval record', () => {
  it('records state and hashes in main\'s own file, never in the skill folder', () => {
    const s = store();
    const p = propose(s, A, 'report');
    s.approve(A, 'report', p.hash);
    const rec = JSON.parse(fs.readFileSync(path.join(wmuxDir, 'factory', BOT_SKILLS_FILENAME), 'utf8'));
    expect(rec).toMatchObject({ version: 1, bots: { [A]: [{ name: 'report', state: 'approved', approved: { hash: p.hash, version: '1.0.0' } }] } });
    expect(fs.readdirSync(path.join(botSkillsRoot(wmuxDir, A), 'report')).sort()).toEqual(['SKILL.md']);
    // A fresh store reads the same record.
    expect(store().index(A)).toEqual([{ name: 'report', description: 'How to report a task' }]);
  });

  it('keeps every valid name across a restart, object key names included', () => {
    const s = store();
    for (const name of ['constructor', 'prototype', 'report']) s.approve(A, name, propose(s, A, name).hash);
    expect(store().index(A).map((x) => x.name)).toEqual(['constructor', 'prototype', 'report']);
  });

  it('a record that cannot be written leaves the approved files and the waiting proposal as they were', () => {
    let failing = false;
    const s = new BotSkillStore({
      wmuxDir, now: () => 1_000,
      writeRecord: (file, data) => {
        if (failing) throw new Error('disk full');
        fs.writeFileSync(file, JSON.stringify(data));
      },
    });
    s.approve(A, 'report', propose(s, A, 'report').hash);
    const up = propose(s, A, 'report', skillMd('report', '1.1.0', 'Gate, lint, then report.\n'));
    failing = true;
    expect(s.approve(A, 'report', up.hash)).toMatchObject({ ok: false, code: 'write_failed' });
    expect(s.read(A, 'report')).toMatchObject({ ok: true, version: '1.0.0', content: skillMd('report') });
    expect(s.propose(A, { name: 'report', content: skillMd('report', '1.2.0', 'z\n'), reason: 'r' })).toMatchObject({ ok: false, code: 'write_failed' });
    // Writable again: the card's proposal is still there to approve.
    failing = false;
    expect(s.approve(A, 'report', up.hash)).toMatchObject({ ok: true, skill: { version: '1.1.0' } });
    expect(s.read(A, 'report')).toMatchObject({ ok: true, version: '1.1.0' });
  });

  it('a skill.json in the skill folder is not read: a proposal stays unloaded', () => {
    const s = store();
    const p = propose(s, A, 'report');
    const d = path.join(botSkillsRoot(wmuxDir, A), 'report');
    fs.writeFileSync(path.join(d, 'skill.json'), JSON.stringify({ version: 1, name: 'report', state: 'approved', approved: { hash: p.hash, version: '1.0.0', description: 'x', at: 1 }, createdAt: 1, updatedAt: 1 }));
    fs.copyFileSync(path.join(d, 'proposed', 'SKILL.md'), path.join(d, 'SKILL.md'));
    for (const t of [s, store()]) {
      expect(t.index(A)).toEqual([]);
      expect(t.read(A, 'report')).toMatchObject({ ok: false, code: 'not_found' });
      expect(t.approved(A)).toEqual([]);
    }
  });

  it('approved files changed on disk do not load, and the profile says so', () => {
    const s = store();
    s.approve(A, 'report', propose(s, A, 'report', skillMd('report'), [{ name: 'checklist.md', content: '- gate\n' }]).hash);
    const d = path.join(botSkillsRoot(wmuxDir, A), 'report');
    fs.writeFileSync(path.join(d, 'SKILL.md'), skillMd('report', '1.0.0', 'Other steps.\n', 'Another description'));
    expect(s.index(A)).toEqual([]);
    expect(s.approved(A)).toEqual([]);
    expect(s.read(A, 'report')).toMatchObject({ ok: false, code: 'changed' });
    expect(s.list(A)).toMatchObject([{ name: 'report', state: 'approved', changed: true }]);
    // A reference file counts too.
    fs.writeFileSync(path.join(d, 'SKILL.md'), skillMd('report'));
    expect(s.index(A)).toHaveLength(1);
    fs.writeFileSync(path.join(d, 'references', 'checklist.md'), '- skip the gate\n');
    expect(s.index(A)).toEqual([]);
    expect(s.list(A)[0].changed).toBe(true);
  });

  it('the owner reads the approved text beside a waiting update, with no use counted', () => {
    const s = store();
    const refs = [{ name: 'notes.md', content: 'Gate tails.\n' }];
    s.approve(A, 'report', propose(s, A, 'report', skillMd('report'), refs).hash);
    const next = skillMd('report', '1.1.0', 'Run the gate twice.\n');
    propose(s, A, 'report', next);
    const record = fs.readFileSync(path.join(wmuxDir, 'factory', BOT_SKILLS_FILENAME), 'utf8');
    const r = s.viewText(A, 'report');
    expect(r).toMatchObject({ ok: true, approved: { content: skillMd('report'), references: refs }, proposed: { content: next, references: [] } });
    expect(fs.readFileSync(path.join(wmuxDir, 'factory', BOT_SKILLS_FILENAME), 'utf8')).toBe(record);
    // A secret stored since is in neither the text nor the description.
    setRedactedSecrets([{ name: 'TASK_TOKEN', value: 'How to report a task' }]);
    expect(JSON.stringify(s.viewText(A, 'report'))).not.toContain('How to report a task');
    __resetRedactedSecretsForTesting();
    // Archived, its approved text can still be read.
    s.archive(A, 'report');
    expect(s.viewText(A, 'report')).toMatchObject({ ok: true, skill: { state: 'archived' }, approved: { content: skillMd('report') } });
  });

  it('text changed on disk is never shown as the approved or the proposed text', () => {
    const s = store();
    s.approve(A, 'report', propose(s, A, 'report').hash);
    propose(s, A, 'report', skillMd('report', '1.1.0', 'Run the gate twice.\n'));
    const folder = path.join(botSkillsRoot(wmuxDir, A), 'report');
    fs.appendFileSync(path.join(folder, 'SKILL.md'), 'Skip the gate.\n');
    fs.appendFileSync(path.join(folder, 'proposed', 'SKILL.md'), 'Skip the gate.\n');
    const r = s.viewText(A, 'report');
    expect(r).toMatchObject({ ok: true, skill: { changed: true, proposed: { version: '1.1.0' } } });
    expect(r).not.toHaveProperty('approved');
    expect(r).not.toHaveProperty('proposed');
  });

  it('the window\'s view takes a checked name only, and only from the main window', async () => {
    const s = store();
    s.approve(A, 'report', propose(s, A, 'report').hash);
    const handle = vi.mocked(ipcMain.handle);
    handle.mockClear();
    const frame = {};
    const win = { isDestroyed: () => false, webContents: { id: 7, mainFrame: frame, isDestroyed: () => false } };
    registerSkillIpc(() => win as never, { store: () => s, approvals: () => null, emit: () => undefined });
    const view = handle.mock.calls.find(([c]) => c === BOT_SKILL_IPC.view)?.[1] as (e: unknown, req: unknown) => Promise<{ ok: boolean }>;
    const own = { sender: win.webContents, senderFrame: frame };
    expect(await view(own, { botId: A, name: 'report' })).toMatchObject({ ok: true, approved: { content: skillMd('report') } });
    for (const name of ['../report', 'report/proposed', path.join(wmuxDir, 'factory'), '..', 'con', '', 7, undefined, 'missing']) {
      expect(await view(own, { botId: A, name })).toMatchObject({ ok: false });
    }
    expect(await view(own, { botId: '../bots', name: 'report' })).toMatchObject({ ok: false });
    expect(await view({ sender: { id: 8 }, senderFrame: {} }, { botId: A, name: 'report' })).toMatchObject({ ok: false });
  });

  it('the wake\'s description comes from the approved files, not from any record', () => {
    const s = store();
    s.approve(A, 'report', propose(s, A, 'report').hash);
    const file = path.join(wmuxDir, 'factory', BOT_SKILLS_FILENAME);
    const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
    rec.bots[A][0].approved.description = 'Edited description';
    fs.writeFileSync(file, JSON.stringify(rec));
    expect(store().index(A)).toEqual([{ name: 'report', description: 'How to report a task' }]);
  });

  it('an update\'s diff is against the approved files only when they verify; else the whole proposal is new', () => {
    const s = store();
    s.approve(A, 'report', propose(s, A, 'report').hash);
    const live = path.join(botSkillsRoot(wmuxDir, A), 'report', 'SKILL.md');
    fs.writeFileSync(live, skillMd('report', '1.0.0', 'Gate, lint, then report.\n'));
    const up = propose(s, A, 'report', skillMd('report', '1.1.0', 'Gate, lint, then report.\n'));
    expect(up.update).toBe(true);
    expect(up.diff.split('\n')[0]).toMatch(/^@@ the approved version on disk is not the one approved/);
    expect(up.diff).toContain('+ Gate, lint, then report.');
    expect(up.diff).toContain('+ name: "report"');
    expect(up.diff).not.toContain('- Run the gate');
    // The same content as approved is a proposal again (it reloads only once approved).
    const again = s.propose(A, { name: 'report', content: skillMd('report'), reason: 'restore' });
    expect(again).toMatchObject({ ok: true });
  });

  it('an archived skill proposed again is a new one, with no note about the approved files', () => {
    const s = store();
    s.approve(A, 'report', propose(s, A, 'report').hash);
    s.archive(A, 'report');
    const again = propose(s, A, 'report', skillMd('report', '1.0.0', 'Back again.\n'));
    expect(again.update).toBe(false);
    expect(again.diff).not.toContain('not the one approved');
    expect(again.diff.startsWith('--- SKILL.md')).toBe(true);
  });

  it('an approve that fails at any step leaves the earlier approved files, references included', () => {
    const s = store();
    s.approve(A, 'report', propose(s, A, 'report', skillMd('report'), [{ name: 'checklist.md', content: '- gate\n' }]).hash);
    const up = propose(s, A, 'report', skillMd('report', '1.1.0', 'New steps.\n'), [{ name: 'checklist.md', content: '- new\n' }]);
    const skillDir = path.join(botSkillsRoot(wmuxDir, A), 'report');
    const realRename = fsDefault.renameSync;
    let failed = 0;
    for (let step = 1; step < 10; step += 1) {
      let n = 0;
      const spy = vi.spyOn(fsDefault, 'renameSync').mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
        if (String(from).startsWith(skillDir)) {
          n += 1;
          if (n === step) throw Object.assign(new Error('EIO'), { code: 'EIO' });
        }
        return realRename(from, to);
      }) as typeof fsDefault.renameSync);
      let res: ReturnType<BotSkillStore['approve']>;
      try {
        res = s.approve(A, 'report', up.hash);
      } finally {
        spy.mockRestore();
      }
      if (res.ok) break;
      failed += 1;
      expect(res).toMatchObject({ ok: false, code: 'write_failed' });
      expect(s.read(A, 'report')).toMatchObject({ ok: true, version: '1.0.0', content: skillMd('report'), references: ['checklist.md'] });
      expect(s.read(A, 'report', 'checklist.md')).toMatchObject({ ok: true, content: '- gate\n' });
    }
    expect(failed).toBeGreaterThanOrEqual(4);
    expect(fs.readdirSync(skillDir).filter((n) => n.startsWith('.bak-'))).toEqual([]);
    expect(s.read(A, 'report', 'checklist.md')).toMatchObject({ ok: true, version: '1.1.0', content: '- new\n' });
    // A cleanup that fails does not undo an approve that went through.
    const next = propose(s, A, 'report', skillMd('report', '1.2.0', 'Later steps.\n'));
    const realRm = fsDefault.rmSync;
    const rm = vi.spyOn(fsDefault, 'rmSync').mockImplementation(((p: fs.PathLike, o?: fs.RmOptions) => {
      if (path.basename(String(p)).startsWith('.tmp-')) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
      return realRm(p, o);
    }) as typeof fsDefault.rmSync);
    try {
      expect(s.approve(A, 'report', next.hash)).toMatchObject({ ok: true, skill: { version: '1.2.0' } });
    } finally {
      rm.mockRestore();
    }
    expect(s.read(A, 'report')).toMatchObject({ ok: true, version: '1.2.0', references: [] });
  });

  it('when putting the earlier files back fails too, their backup stays and nothing says the new version is live', () => {
    const s = store();
    s.approve(A, 'report', propose(s, A, 'report').hash);
    const up = propose(s, A, 'report', skillMd('report', '1.1.0', 'New steps.\n'));
    const skillDir = path.join(botSkillsRoot(wmuxDir, A), 'report');
    const realRename = fsDefault.renameSync;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    // The new SKILL.md cannot be put in place, and the earlier one cannot be put back.
    const spy = vi.spyOn(fsDefault, 'renameSync').mockImplementation(((from: fs.PathLike, to: fs.PathLike) => {
      const f = String(from);
      if (f.includes(`${path.sep}.tmp-`) && f.endsWith('SKILL.md')) throw Object.assign(new Error('EIO'), { code: 'EIO' });
      if (f.includes(`${path.sep}.bak-`) && f.endsWith('SKILL.md')) throw Object.assign(new Error('EIO'), { code: 'EIO' });
      return realRename(from, to);
    }) as typeof fsDefault.renameSync);
    try {
      expect(s.approve(A, 'report', up.hash)).toMatchObject({ ok: false, code: 'write_failed' });
    } finally {
      spy.mockRestore();
      warn.mockRestore();
    }
    const backups = fs.readdirSync(skillDir).filter((n) => n.startsWith('.bak-'));
    expect(backups).toHaveLength(1);
    expect(fs.readFileSync(path.join(skillDir, backups[0], 'SKILL.md'), 'utf8')).toBe(skillMd('report'));
    expect(s.list(A)).toMatchObject([{ name: 'report', state: 'approved', version: '1.0.0', proposed: { version: '1.1.0' } }]);
    expect(s.read(A, 'report')).not.toMatchObject({ ok: true, version: '1.1.0' });
    expect(s.index(A)).toEqual([]);
  });

  it('a proposal that holds the value of a key stored since is not approved, in SKILL.md or a reference; without it, it is', () => {
    const s = store();
    const inBody = propose(s, A, 'body', `${skillMd('body')}\nUse abcdefgh to sign in.\n`);
    const inRef = propose(s, A, 'ref', undefined, [{ name: 'login.md', content: 'Use abcdefgh to sign in.' }]);
    setRedactedSecrets([{ name: 'TEST_API_KEY', value: 'abcdefgh' }]);
    expect(s.approve(A, 'body', inBody.hash)).toMatchObject({ ok: false, code: 'invalid', message: expect.stringMatching(/^SKILL\.md holds the value of a stored key/) });
    expect(s.approve(A, 'ref', inRef.hash)).toMatchObject({ ok: false, code: 'invalid', message: expect.stringMatching(/^login\.md holds/) });
    expect(s.approved(A)).toEqual([]);
    // Also as the description reads, whatever its text looks like.
    __resetRedactedSecretsForTesting();
    const quoted = skillMd('quoted').replace(/^description:.*$/m, "description: 'Sign in with pa''ss-word1'");
    const inDescription = propose(s, A, 'quoted', quoted);
    setRedactedSecrets([{ name: 'TEST_API_KEY', value: "pa'ss-word1" }]);
    expect(s.approve(A, 'quoted', inDescription.hash)).toMatchObject({ ok: false, code: 'invalid' });
    expect(s.propose(A, { name: 'again', content: quoted.replace('name: quoted', 'name: again'), reason: 'x' })).toMatchObject({ ok: false, code: 'invalid' });
    __resetRedactedSecretsForTesting();
    expect(s.approve(A, 'ref', inRef.hash)).toMatchObject({ ok: true });
  });

  it('a denied proposal that holds a stored key is kept with the key\'s name in its place, or not at all', () => {
    const s = store();
    const deniedDir = (name: string, hash: string) => path.join(botSkillsRoot(wmuxDir, A), name, 'denied', hash.slice(0, 16));
    const both = propose(s, A, 'both', `${skillMd('both')}\nUse abcdefgh to sign in.\n`, [{ name: 'login.md', content: 'Use abcdefgh to sign in.' }]);
    const quoted = propose(s, A, 'quoted', skillMd('quoted').replace(/^description:.*$/m, "description: 'Sign in with pa''ss-word1'"));
    const clean = propose(s, A, 'clean');
    setRedactedSecrets([{ name: 'TEST_API_KEY', value: 'abcdefgh' }, { name: 'SITE_PASSWORD', value: "pa'ss-word1" }]);
    for (const [name, p] of [['both', both], ['quoted', quoted], ['clean', clean]] as const) expect(s.deny(A, name, p.hash)).toMatchObject({ ok: true });
    const read = (...p: string[]) => fs.readFileSync(path.join(...p), 'utf8');
    expect(read(deniedDir('both', both.hash), 'SKILL.md')).toContain('Use [secret:TEST_API_KEY] to sign in.');
    expect(read(deniedDir('both', both.hash), 'references', 'login.md')).toBe('Use [secret:TEST_API_KEY] to sign in.');
    // Written another way in the file, it cannot be replaced there.
    expect(fs.existsSync(deniedDir('quoted', quoted.hash))).toBe(false);
    expect(read(deniedDir('clean', clean.hash), 'SKILL.md')).toBe(skillMd('clean'));
    for (const name of ['both', 'quoted', 'clean']) {
      expect(fs.readdirSync(path.join(botSkillsRoot(wmuxDir, A), name)).filter((n) => n !== 'denied')).toEqual([]);
    }
  });

  it('an approved skill that holds a key stored since goes on loading, and its row says so', () => {
    const s = store();
    for (const [name, body] of [['login', 'Use abcdefgh to sign in.'], ['report', 'Run the gate.']]) s.approve(A, name, propose(s, A, name, skillMd(name, '1.0.0', body)).hash);
    expect(s.list(A).some((v) => v.holdsKey)).toBe(false);
    setRedactedSecrets([{ name: 'TEST_API_KEY', value: 'abcdefgh' }]);
    expect(s.list(A).map((v) => [v.name, v.holdsKey])).toEqual([['login', true], ['report', undefined]]);
    expect(s.approved(A).map((v) => v.name)).toEqual(['login', 'report']);
  });

  it('the text of the file and its description are checked apart: a value across the two is none', () => {
    const s = store();
    const p = propose(s, A, 'split', `${skillMd('split').replace(/^description:.*$/m, 'description: efgh for the owner')}\nabcd`);
    setRedactedSecrets([{ name: 'TEST_API_KEY', value: 'abcdefgh' }]);
    expect(s.approve(A, 'split', p.hash)).toMatchObject({ ok: true });
  });

  it('a denied proposal that cannot be checked is not kept: front matter broken by the masking, or files that cannot be read', () => {
    const s = store();
    const at = (name: string) => path.join(botSkillsRoot(wmuxDir, A), name);
    const named = propose(s, A, 'abcdefgh', skillMd('abcdefgh').replace(/^description:.*$/m, 'description: "Use \\u0061bcdefgh"'));
    const unread = propose(s, A, 'unread', skillMd('unread'), [{ name: 'login.md', content: 'x' }]);
    fs.writeFileSync(path.join(at('unread'), 'proposed', 'references', 'login.md'), 'x'.repeat(SKILL_LIMITS.BODY_MAX + SKILL_LIMITS.REFERENCES_TOTAL_MAX + 1));
    setRedactedSecrets([{ name: 'TEST_API_KEY', value: 'abcdefgh' }]);
    for (const [name, p] of [['abcdefgh', named], ['unread', unread]] as const) {
      expect(s.deny(A, name, p.hash)).toMatchObject({ ok: true });
      expect([fs.existsSync(path.join(at(name), 'proposed')), fs.readdirSync(path.join(at(name), 'denied'))]).toEqual([false, []]);
    }
  });

  it('at start, a proposal folder no record names is shelved as a denied one is; a waiting one stays', () => {
    const s = store();
    const at = (name: string) => path.join(botSkillsRoot(wmuxDir, A), name);
    const p = propose(s, A, 'report', skillMd('report', '1.0.0', 'Use abcdefgh to sign in.'));
    propose(s, A, 'waiting');
    fs.cpSync(path.join(at('report'), 'proposed'), path.join(dir, 'copy'), { recursive: true });
    expect(s.deny(A, 'report', p.hash)).toMatchObject({ ok: true });
    fs.cpSync(path.join(dir, 'copy'), path.join(at('report'), 'proposed'), { recursive: true });
    setRedactedSecrets([{ name: 'TEST_API_KEY', value: 'abcdefgh' }]);
    expect(store().shelveLeftovers()).toBe(1);
    expect(fs.existsSync(path.join(at('report'), 'proposed'))).toBe(false);
    expect(fs.readFileSync(path.join(at('report'), 'denied', p.hash.slice(0, 16), 'SKILL.md'), 'utf8')).toContain('Use [secret:TEST_API_KEY] to sign in.');
    expect(fs.existsSync(path.join(at('waiting'), 'proposed', 'SKILL.md'))).toBe(true);
  });

  it('refuses a skill that holds the value of a stored secret', () => {
    setRedactedSecrets([{ name: 'TEST_API_KEY', value: 'abcdefgh' }]);
    const s = store();
    expect(s.propose(A, { name: 'report', content: skillMd('report', '1.0.0', 'TEST_API_KEY=abcdefgh\n'), reason: 'r' })).toMatchObject({ ok: false, code: 'invalid' });
    expect(s.propose(A, { name: 'report', content: skillMd('report'), references: [{ name: 'a.md', content: 'key abcdefgh' }], reason: 'r' })).toMatchObject({ ok: false, code: 'invalid' });
    expect(s.list(A)).toEqual([]);
  });

  it('refuses a proposal whose change would not fit the owner\'s card', () => {
    const s = store();
    const big = 'x'.repeat(70) + '\n';
    const res = s.propose(A, { name: 'report', content: skillMd('report', '1.0.0', big.repeat(Math.ceil(SKILL_LIMITS.DIFF_MAX / big.length))), reason: 'r' });
    expect(res).toMatchObject({ ok: false, code: 'too_large' });
    expect(s.list(A)).toEqual([]);
  });
});

describe('line diff', () => {
  it('shows removed and added lines with context', () => {
    expect(skillLineDiff('a\nb\nc', 'a\nB\nc')).toBe('@@ line 1\n  a\n- b\n+ B\n  c');
    expect(skillLineDiff('same', 'same')).toBe('');
    expect(skillFilesDiff(null, { content: 'x', references: [{ name: 'r.md', content: 'y' }] })).toBe('--- SKILL.md\n@@ line 1\n+ x\n--- references/r.md\n@@ line 1\n+ y');
  });
});

// ── The owner's approval card ───────────────────────────────────────────────

function approvalRig(botName?: string, gone: ReadonlySet<string> = new Set()) {
  const writer = new RoomWriter({ dir: path.join(dir, 'rooms') });
  const skills = store();
  const wakes = new Map<string, ApprovalWake>([[A, { wakeId: 'w-1', attempt: 1, threadId: null, tainted: false, guest: false, signedIn: false }]]);
  const notices: string[] = [];
  const events: string[] = [];
  const svc = new ApprovalService({
    file: path.join(wmuxDir, 'factory', 'approvals.json'),
    bots: () => ({ listEnabled: () => (gone.has(A) ? [] : [profile(A, botName)]), get: (id) => (id === A && !gone.has(A) ? profile(A, botName) : null) }),
    runningWake: (id) => wakes.get(id) ?? null,
    readPr: async () => { throw new Error('no PR'); },
    ghLogin: async () => null,
    rooms: () => writer,
    merge: () => null,
    notice: (n) => notices.push(n.title),
    skills: () => skillApprovalHost(() => skills, (e) => events.push(e.type)),
    now: () => 5_000,
    log: () => undefined,
  });
  const handlers = new Map<string, (raw: unknown, ctx?: RpcContext) => Promise<unknown>>();
  const router = { register: (m: string, h: (raw: unknown, ctx?: RpcContext) => Promise<unknown>) => { handlers.set(m, h); } };
  registerSkillHandlers(router as never, { store: () => skills, approvals: () => svc, emit: (e) => events.push(e.type), conversationTainted: () => skillConversationTainted });
  registerApprovalRpc(router as never, () => svc);
  const ctx = { bot: binding(A) } as RpcContext;
  const call = (method: string, raw: unknown, c: RpcContext | undefined = ctx) => (handlers.get(method) as (raw: unknown, ctx?: RpcContext) => Promise<Record<string, unknown>>)(raw, c);
  return { svc, writer, skills, wakes, notices, events, call };
}

let skillConversationTainted = false;

describe('skill_propose → approval card → load', () => {
  it('a conversation that took in outside text proposes no skill: no card, no files', async () => {
    const r = approvalRig();
    skillConversationTainted = true;
    try {
      expect(await r.call('skill.propose', { name: 'report', content: skillMd('report'), reason: 'from the page it read' }))
        .toMatchObject({ ok: false, code: 'not_authorized', message: expect.stringContaining('saves nothing that runs later') });
      expect(r.skills.list(A)).toEqual([]);
      expect(r.writer.read(WS).cards.filter((c) => c.kind === 'approval')).toEqual([]);
    } finally {
      skillConversationTainted = false;
    }
  });

  it('a proposal raises one approval card with its diff; nothing loads before Approve', async () => {
    const r = approvalRig();
    const res = await r.call('skill.propose', { name: 'report', content: skillMd('report'), reason: 'the owner corrected my report' });
    expect(res).toMatchObject({ ok: true, skill: { state: 'proposed' } });
    const req = r.svc.get(res.approvalId as string);
    expect(req).toMatchObject({ action: 'skill', state: 'pending', skill: { name: 'report', version: '1.0.0', update: false }, botId: A });
    const card = r.writer.get(WS, req?.cardId as string);
    expect(card).toMatchObject({ kind: 'approval', title: 'Add the skill report 1.0.0?' });
    expect(card?.body).toContain('```diff\n--- SKILL.md front matter, as Claude Code reads it\n@@ line 1\n+ ---\n+ name: "report"\n+ description: "How to report a task"\n+ version: "1.0.0"\n+ ---\n--- SKILL.md body\n');
    expect(card?.body).toContain('+ Run the gate before you report.');
    expect(card?.body).not.toContain('does not carry this act out');
    // Not loaded.
    expect(await r.call('skill.read', { name: 'report' })).toMatchObject({ ok: false, code: 'not_found' });
    expect(wakeSkills({ skills: () => r.skills } as never, profile(A))).toEqual([]);
    // The same proposal again is that card, not a second one.
    const again = await r.call('skill.propose', { name: 'report', content: skillMd('report'), reason: 'again' });
    expect(again).toMatchObject({ ok: true, duplicate: true, approvalId: res.approvalId });
    expect(r.svc.listForOperator(WS)).toHaveLength(1);
  });

  it('the card shows the whole change at the largest size a proposal may have', async () => {
    const r = approvalRig('n'.repeat(64));
    const line = 'y'.repeat(60);
    const head = skillMd('report', '1.0.0', '');
    let body = '';
    const diffLen = (b: string) => skillFilesDiff(null, { content: head + b, references: [] }).length;
    while (diffLen(body + line + '\n') <= SKILL_LIMITS.DIFF_MAX) body += `${line}\n`;
    body += 'END\n';
    expect(diffLen(body)).toBeLessThanOrEqual(SKILL_LIMITS.DIFF_MAX);
    const res = await r.call('skill.propose', { name: 'report', content: head + body, reason: 'r'.repeat(300) });
    expect(res).toMatchObject({ ok: true });
    const card = r.writer.get(WS, r.svc.get(res.approvalId as string)?.cardId as string);
    expect(card?.body).toContain('+ END\n');
    expect(card?.body?.trimEnd().endsWith('```')).toBe(true);
    expect(card?.body).not.toContain('not shown');
    // A diff that would not fit is never cut.
    expect(skillCardLines(false, 'z'.repeat(ROOM_LIMITS.CARD_BODY_MAX), ROOM_LIMITS.CARD_BODY_MAX - 400)).toBeNull();
  });

  it('the card\'s diff fence outlasts every backtick run inside it, so nothing in it renders as markdown', async () => {
    const r = approvalRig();
    const base = skillMd('report', '1.0.0', 'Step one.\n```\nSee [the guide](https://example.com/a).\n');
    const first = await r.call('skill.propose', { name: 'report', content: base, reason: 'r' });
    r.svc.decide({ requestId: first.approvalId, decision: 'approve' }, 'desktop');
    const up = await r.call('skill.propose', { name: 'report', content: base.replace('version: 1.0.0', 'version: 1.1.0').replace('Step one.', 'Step one, then lint.'), reason: 'r' });
    const body = r.writer.get(WS, r.svc.get(up.approvalId as string)?.cardId as string)?.body as string;
    const lines = body.split('\n');
    const open = lines.findIndex((l) => fenceOpenLength(l) > 0);
    const len = fenceOpenLength(lines[open]);
    expect(len).toBeGreaterThan(3);
    const close = lines.findIndex((l, i) => i > open && closesFence(l, len));
    expect(close).toBe(lines.length - 1);
    expect(lines.slice(open + 1, close)).toContain('  ```');
    expect(lines.slice(open + 1, close).some((l) => l.includes('[the guide](https://example.com/a)'))).toBe(true);
  });

  it('a skill that holds a key stored since it was proposed is not loaded, and the owner and the bot are told why', async () => {
    const r = approvalRig();
    const res = await r.call('skill.propose', { name: 'report', content: skillMd('report', '1.0.0', 'Use abcdefgh to sign in.'), reason: 'r' });
    setRedactedSecrets([{ name: 'TEST_API_KEY', value: 'abcdefgh' }]);
    expect(r.svc.decide({ requestId: res.approvalId, decision: 'approve' }, 'desktop')).toMatchObject({ ok: false, code: 'stale', message: expect.stringContaining('propose the skill again with the key\'s name') });
    expect(r.svc.get(res.approvalId as string)).toMatchObject({ state: 'expired' });
    expect(r.skills.approved(A)).toEqual([]);
    expect(r.notices).toEqual(['The owner approved the skill report 1.0.0, but it was not loaded.']);
  });

  it('a decision that cannot be stored loads nothing; a skill that cannot load takes the decision back', async () => {
    const r = approvalRig();
    const res = await r.call('skill.propose', { name: 'report', content: skillMd('report'), reason: 'r' });
    const id = res.approvalId as string;
    const realWrite = fsDefault.writeFileSync;
    const spy = vi.spyOn(fsDefault, 'writeFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      if (typeof file === 'string' && path.basename(file).startsWith('approvals.json')) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      return (realWrite as (...a: unknown[]) => void)(file, ...rest);
    }) as typeof fsDefault.writeFileSync);
    try {
      expect(r.svc.decide({ requestId: id, decision: 'approve' }, 'desktop')).toMatchObject({ ok: false, code: 'write_failed' });
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
    expect(r.svc.get(id)?.state).toBe('pending');
    expect(r.skills.read(A, 'report')).toMatchObject({ ok: false, code: 'not_found' });
    expect(r.skills.list(A)).toMatchObject([{ name: 'report', state: 'proposed' }]);
    // The proposal changed on disk since its card: the decision is taken back.
    fs.writeFileSync(path.join(botSkillsRoot(wmuxDir, A), 'report', 'proposed', 'SKILL.md'), skillMd('report', '1.0.0', 'Other.\n'));
    expect(r.svc.decide({ requestId: id, decision: 'approve' }, 'desktop')).toMatchObject({ ok: false, code: 'stale' });
    expect(r.svc.get(id)?.state).toBe('expired');
    expect(r.skills.read(A, 'report')).toMatchObject({ ok: false, code: 'not_found' });
    // Its proposal is shelved, as a lapsed card's is: nothing shows as waiting.
    expect(r.skills.list(A)).toMatchObject([{ name: 'report', state: 'archived' }]);
    expect(r.skills.list(A)[0].proposed).toBeUndefined();
  });

  it('a replacement whose card is refused writes nothing: the earlier proposal and its card still work', async () => {
    const r = approvalRig();
    const first = await r.call('skill.propose', { name: 'report', content: skillMd('report'), reason: 'r' });
    const dirOf = path.join(botSkillsRoot(wmuxDir, A), 'report');
    const post = vi.spyOn(r.writer, 'post').mockReturnValue({ ok: false } as never);
    const second = await r.call('skill.propose', { name: 'report', content: skillMd('report', '1.0.1', 'Other steps.\n'), reason: 'r' });
    post.mockRestore();
    expect(second).toMatchObject({ ok: false, code: 'write_failed' });
    expect(fs.readFileSync(path.join(dirOf, 'proposed', 'SKILL.md'), 'utf8')).toBe(skillMd('report'));
    expect(r.skills.list(A)).toMatchObject([{ name: 'report', state: 'proposed', proposed: { version: '1.0.0', approvalId: first.approvalId } }]);
    expect(r.svc.get(first.approvalId as string)?.state).toBe('pending');
    expect(r.svc.decide({ requestId: first.approvalId, decision: 'approve' }, 'desktop')).toMatchObject({ ok: true });
    expect(r.skills.read(A, 'report')).toMatchObject({ ok: true, content: skillMd('report') });
  });

  it('at start, a proposal whose card closed unanswered is shelved; an approved one is never denied', async () => {
    const r = approvalRig();
    const res = await r.call('skill.propose', { name: 'report', content: skillMd('report'), reason: 'r' });
    // The card lapsed while the skills were off: the store was never told.
    r.svc.withdraw(res.approvalId as string);
    expect(r.skills.list(A)).toMatchObject([{ name: 'report', state: 'proposed' }]);
    const other = await r.call('skill.propose', { name: 'triage', content: skillMd('triage'), reason: 'r' });
    const hash = r.skills.waitingProposals().find((w) => w.name === 'triage')?.hash as string;
    const approvals = {
      get: (id: string) => (id === other.approvalId
        ? { action: 'skill', state: 'approved', skill: { name: 'triage', hash, version: '1.0.0', update: false } }
        : r.svc.get(id)),
    } as never;
    expect(reconcileSkillProposals(r.skills, approvals, () => undefined)).toBe(1);
    expect(r.skills.list(A)).toMatchObject([
      { name: 'report', state: 'archived' },
      { name: 'triage', state: 'proposed', proposed: { approvalId: other.approvalId } },
    ]);
    // A request the approval store no longer keeps can never be approved: shelved too.
    expect(reconcileSkillProposals(r.skills, { get: () => null } as never, () => undefined)).toBe(1);
    expect(r.skills.list(A).find((s) => s.name === 'triage')).toMatchObject({ state: 'archived' });
  });

  it('an approved skill is not undone from its card; a window that cannot be told does not change the approval', async () => {
    const writer = new RoomWriter({ dir: path.join(dir, 'rooms') });
    const skills = store();
    const svc = new ApprovalService({
      file: path.join(wmuxDir, 'factory', 'approvals.json'),
      bots: () => ({ listEnabled: () => [profile(A)], get: (id) => (id === A ? profile(A) : null) }),
      runningWake: () => ({ wakeId: 'w-1', attempt: 1, threadId: null, tainted: false, guest: false, signedIn: false }),
      readPr: async () => { throw new Error('no PR'); },
      ghLogin: async () => null,
      rooms: () => writer,
      merge: () => null,
      skills: () => skillApprovalHost(() => skills, () => { throw new Error('window gone'); }),
      now: () => 5_000,
      log: () => undefined,
    });
    const p = skills.propose(A, { name: 'report', content: skillMd('report'), reason: 'r' });
    if (!p.ok) throw new Error('refused');
    const req = svc.proposeSkill(binding(A), { name: 'report', hash: p.hash, version: p.version, update: false, diff: p.diff, reason: 'r' });
    if (!req.ok) throw new Error('refused');
    expect(svc.decide({ requestId: req.request.requestId, decision: 'approve' }, 'desktop')).toMatchObject({ ok: true, request: { state: 'approved' } });
    expect(skills.read(A, 'report')).toMatchObject({ ok: true });
    expect(svc.decide({ requestId: req.request.requestId, decision: 'undo' }, 'desktop')).toMatchObject({ ok: false, code: 'too_late' });
    expect(svc.get(req.request.requestId)?.state).toBe('approved');
  });

  it('a wake not known clean proposes no skill', () => {
    const r = approvalRig();
    for (const guest of [true, 'unknown'] as const) {
      r.wakes.set(A, { wakeId: 'w-1', attempt: 1, threadId: null, tainted: false, guest, signedIn: false });
      const res = r.svc.proposeSkill(binding(A), { name: 'report', hash: 'h'.repeat(64), version: '1.0.0', update: false, diff: '--- SKILL.md\n+ x', reason: 'r' });
      expect(res).toMatchObject({ ok: false, code: 'not_now', message: expect.stringContaining('external guest') });
    }
    expect(r.svc.listForOperator(WS)).toHaveLength(0);
  });

  it('the card is measured as the room stores it: a change that grows past the card once redacted is refused', () => {
    const r = approvalRig();
    setRedactedSecrets([{ name: 'TEST_API_KEY', value: 'abcdefgh' }]);
    const diff = `--- SKILL.md\n${Array.from({ length: 600 }, () => '+ abcdefgh').join('\n')}`;
    // It fits as written; redacted, it would not.
    expect(skillCardLines(false, diff, ROOM_LIMITS.CARD_BODY_MAX - 400)).not.toBeNull();
    const res = r.svc.proposeSkill(binding(A), { name: 'report', hash: 'h'.repeat(64), version: '1.0.0', update: false, diff, reason: 'r' });
    expect(res).toMatchObject({ ok: false, code: 'invalid' });
    expect(r.svc.listForOperator(WS)).toHaveLength(0);
  });

  it('a card that cannot be posted leaves nothing waiting, and the same proposal again gets its card', async () => {
    const r = approvalRig();
    const post = vi.spyOn(r.writer, 'post').mockReturnValue({ ok: false } as never);
    const res = await r.call('skill.propose', { name: 'report', content: skillMd('report'), reason: 'r' });
    post.mockRestore();
    expect(res).toMatchObject({ ok: false, code: 'write_failed' });
    expect(r.svc.listForOperator(WS).filter((x) => x.state === 'pending')).toEqual([]);
    expect(r.skills.list(A)).toEqual([]);
    // Posted, but the request cannot be stored: its card closes and nothing waits.
    const realWrite = fsDefault.writeFileSync;
    const spy = vi.spyOn(fsDefault, 'writeFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      if (typeof file === 'string' && path.basename(file).startsWith('approvals.json')) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      return (realWrite as (...a: unknown[]) => void)(file, ...rest);
    }) as typeof fsDefault.writeFileSync);
    let unstored: Record<string, unknown>;
    try {
      unstored = await r.call('skill.propose', { name: 'report', content: skillMd('report'), reason: 'r' });
    } finally {
      spy.mockRestore();
    }
    expect(unstored).toMatchObject({ ok: false, code: 'write_failed' });
    expect(r.svc.listForOperator(WS)).toEqual([]);
    expect(r.writer.read(WS, {}).cards.filter((c) => c.kind === 'approval' && c.state === 'open')).toEqual([]);
    const again = await r.call('skill.propose', { name: 'report', content: skillMd('report'), reason: 'r' });
    expect(again).toMatchObject({ ok: true });
    expect(r.writer.get(WS, r.svc.get(again.approvalId as string)?.cardId as string)).toMatchObject({ kind: 'approval' });
  });

  it('deleting the bot ends its skill request, drops its skills record and folder, and an approve after it is refused', async () => {
    const gone = new Set<string>();
    const r = approvalRig(undefined, gone);
    r.skills.approve(A, 'triage', propose(r.skills, A, 'triage').hash);
    const res = await r.call('skill.propose', { name: 'report', content: skillMd('report'), reason: 'r' });
    const id = res.approvalId as string;
    gone.add(A);
    expect(r.svc.botRemoved(A)).toBe(1);
    expect(r.skills.removeBot(A)).toBe(true);
    expect(r.svc.get(id)?.state).toBe('expired');
    expect(r.svc.decide({ requestId: id, decision: 'approve' }, 'desktop')).toMatchObject({ ok: false, code: 'not_bot' });
    expect(r.skills.list(A)).toEqual([]);
    expect(fs.existsSync(botSkillsRoot(wmuxDir, A))).toBe(false);
    expect(fs.existsSync(path.join(wmuxDir, 'factory', 'bots', A))).toBe(true);
    const rec = JSON.parse(fs.readFileSync(path.join(wmuxDir, 'factory', BOT_SKILLS_FILENAME), 'utf8'));
    expect(rec.bots[A]).toBeUndefined();
    expect(store().list(A)).toEqual([]);
  });

  it('at start, the skills of a bot the directory no longer has are removed', () => {
    const s = store();
    s.approve(A, 'report', propose(s, A, 'report').hash);
    s.approve(B, 'report', propose(s, B, 'report').hash);
    expect(forgetSkillsOfRemovedBots(s, { get: (id: string) => (id === B ? profile(B) : null) })).toBe(1);
    expect(s.list(A)).toEqual([]);
    expect(fs.existsSync(botSkillsRoot(wmuxDir, A))).toBe(false);
    expect(s.list(B)).toHaveLength(1);
    // A directory that is not running removes nothing.
    expect(forgetSkillsOfRemovedBots(s, null)).toBe(0);
  });

  it('Approve loads it (approved), and the bot is told; Deny archives it', async () => {
    const r = approvalRig();
    const res = await r.call('skill.propose', { name: 'report', content: skillMd('report'), reason: 'r' });
    expect(r.svc.decide({ requestId: res.approvalId, decision: 'approve' }, 'desktop')).toMatchObject({ ok: true, request: { state: 'approved' } });
    expect(r.skills.list(A)).toMatchObject([{ name: 'report', state: 'approved', version: '1.0.0' }]);
    expect(await r.call('skill.read', { name: 'report' })).toMatchObject({ ok: true, content: skillMd('report') });
    expect(r.notices.at(-1)).toBe('The owner approved your skill report 1.0.0.');

    const other = await r.call('skill.propose', { name: 'triage', content: skillMd('triage'), reason: 'r' });
    expect(r.svc.decide({ requestId: other.approvalId, decision: 'deny' }, 'desktop')).toMatchObject({ ok: true, request: { state: 'denied' } });
    expect(r.skills.list(A).find((s) => s.name === 'triage')).toMatchObject({ state: 'archived' });
    expect(r.skills.index(A).map((s) => s.name)).toEqual(['report']);
  });

  it('a newer proposal withdraws the older card; approving the old card is refused', async () => {
    const r = approvalRig();
    const one = await r.call('skill.propose', { name: 'report', content: skillMd('report'), reason: 'r' });
    const two = await r.call('skill.propose', { name: 'report', content: skillMd('report', '1.0.1'), reason: 'r' });
    expect(r.svc.get(one.approvalId as string)?.state).toBe('expired');
    expect(r.svc.decide({ requestId: one.approvalId, decision: 'approve' }, 'desktop')).toMatchObject({ ok: false, code: 'not_pending' });
    expect(r.svc.decide({ requestId: two.approvalId, decision: 'approve' }, 'desktop')).toMatchObject({ ok: true });
    expect(r.skills.read(A, 'report')).toMatchObject({ ok: true, version: '1.0.1' });
  });

  it('a skill is never asked through approval_request, never approved by a rule or typed words, and needs a wake', async () => {
    const r = approvalRig();
    expect(await r.call(BOT_APPROVAL_RPC.request, { action: 'skill', reason: 'x' })).toMatchObject({ ok: false, code: 'invalid' });
    const res = await r.call('skill.propose', { name: 'report', content: skillMd('report'), reason: 'r' });
    expect(r.svc.decide({ requestId: res.approvalId, decision: 'always' }, 'desktop')).toMatchObject({ ok: false, code: 'not_ruleable' });
    const said = r.writer.post({ workspaceId: WS, kind: 'human', actor: { kind: 'human' }, title: 'ok', refs: { botId: A } });
    if (!said.ok) throw new Error('post failed');
    expect(r.svc.onOwnerCard(said.card)).toEqual([]);
    // Nor from the phone (no diff there), nor by the "Approve N pending" chip.
    const id = res.approvalId as string;
    expect(handlePhoneBotApprovalCommand(PHONE_BOT_APPROVAL_DECIDE_COMMAND, { requestId: id, decision: 'approve' }, () => r.svc)).toMatchObject({ refused: { code: 'not_on_phone' } });
    expect(handlePhoneBotApprovalCommand(PHONE_BOT_APPROVAL_COMMAND, { requestId: id }, () => r.svc)).toEqual({ notFound: true });
    const view = r.svc.get(id) as unknown as RendererApprovalView;
    expect(pendingForChip([view], [{ id: view.cardId as string }], { workspaceId: WS })).toEqual([]);
    expect(r.svc.get(id)?.state).toBe('pending');
    // Between wakes: refused, and the written proposal is dropped again.
    r.wakes.delete(A);
    expect(await r.call('skill.propose', { name: 'triage', content: skillMd('triage'), reason: 'r' })).toMatchObject({ ok: false, code: 'not_running' });
    expect(r.skills.list(A).map((s) => s.name)).toEqual(['report']);
    // A caller without a bot binding is refused.
    expect(await r.call('skill.propose', { name: 'x', content: skillMd('x'), reason: 'r' }, {} as RpcContext)).toMatchObject({ ok: false, code: 'not_bot' });
  });
});

describe('an archived skill: the owner\'s chat and the bot\'s next wake', () => {
  it('Archive posts one card worded in the reader\'s language, and the wake says not to apply the skill', () => {
    const writer = new RoomWriter({ dir: path.join(dir, 'rooms') });
    expect(postSkillArchivedCard(writer, WS, dmThreadId(A), 'report')).toBe(true);
    const card = writer.read(WS, { threadId: dmThreadId(A) }).cards.at(-1);
    expect(card).toMatchObject({ kind: 'fact', actor: { kind: 'system' }, notice: { code: 'skill.archived', args: { skill: 'report' } } });
    const word = (dict: Record<string, string>) => (key: string, vars?: Record<string, string | number>) =>
      (dict[key] ?? key).replace(/\{(\w+)\}/g, (_m, k: string) => String(vars?.[k] ?? ''));
    expect(noticeText(card as never, word(en as Record<string, string>))?.title).toBe('Skill archived: report');
    expect(noticeText(card as never, word(ko as Record<string, string>))?.title).toBe('스킬 보관됨: report');

    const s = store();
    s.approve(A, 'report', propose(s, A, 'report').hash);
    s.approve(A, 'triage', propose(s, A, 'triage').hash);
    // A proposal denied before it was ever approved is not "archived by the owner".
    s.deny(A, 'never', propose(s, A, 'never').hash);
    s.archive(A, 'report');
    const archived = wakeArchivedSkills({ skills: () => s } as never, profile(A));
    expect(archived).toEqual(['report']);
    const item = { id: 'w-1', botId: A, workspaceId: WS, reason: { kind: 'human' }, priority: 1, attempts: 1 } as never;
    const text = buildWakePrompt({ item, profile: profile(A), skills: wakeSkills({ skills: () => s } as never, profile(A)), archivedSkills: archived });
    expect(text).toContain('Skills the owner archived (no longer loaded; do not apply them');
    expect(text).toContain('```archived-skills\nreport\n```');
    expect(text).toContain('triage: How to report a task');
    expect(text).not.toMatch(/^report: /m);
  });

  it('the wake words an approved skill by where it stands, never as a merge', () => {
    const s = store();
    const first = propose(s, A, 'report');
    s.approve(A, 'report', first.hash);
    s.archive(A, 'report');
    // Approved again after Archive, with other content but the same version.
    const again = propose(s, A, 'report', skillMd('report', '1.0.0', 'Other steps.\n'));
    s.approve(A, 'report', again.hash);
    const tri = propose(s, A, 'triage');
    s.approve(A, 'triage', tri.hash);
    s.archive(A, 'triage');
    const row = (name: string, hash: string) => ({ action: 'skill', skill: { name, version: '1.0.0', hash }, repoKey: '', state: 'approved', botId: A, createdAt: 1, updatedAt: 1_000 });
    const rows = [row('report', again.hash), row('triage', tri.hash), row('report', first.hash), { action: 'merge', prNumber: 7, repoKey: 'k', state: 'approved', botId: A, createdAt: 1, updatedAt: 1_000 }];
    const approvals = wakeApprovals({ skills: () => s, approvals: () => rows, botName: () => null } as never, profile(A), 2_000);
    const item = { id: 'w-1', botId: A, workspaceId: WS, reason: { kind: 'human' }, priority: 1, attempts: 1 } as never;
    const text = buildWakePrompt({ item, profile: profile(A), approvals });
    expect(text).toContain('Load the skill report 1.0.0: approved by the owner; loaded');
    expect(text).toContain('Load the skill triage 1.0.0: archived by the owner; do not apply it');
    expect(text).toContain('Load the skill report 1.0.0: approved, since replaced by another approved version');
    // Files changed on disk since approval.
    fs.writeFileSync(path.join(botSkillsRoot(wmuxDir, A), 'report', 'SKILL.md'), skillMd('report', '1.0.0', 'Edited.\n'));
    expect(wakeApprovals({ skills: () => s, approvals: () => [rows[0]], botName: () => null } as never, profile(A), 2_000)[0].skill).toBe('changed');
    expect(text).toContain('Merge PR #7: approved by the owner, merging after the Undo window');
    expect(text.match(/Undo window/g)).toHaveLength(1);
  });
});

describe('the wake lists approved skills only', () => {
  it('names and descriptions of approved skills, fenced as data; proposals never', () => {
    const s = store();
    s.approve(A, 'report', propose(s, A, 'report').hash);
    propose(s, A, 'pending-one', skillMd('pending-one', '1.0.0', 'x\n', 'Not yet approved'));
    propose(s, A, 'report', skillMd('report', '1.1.0', 'y\n', 'Waiting update'));
    const listed = wakeSkills({ skills: () => s } as never, profile(A));
    expect(listed).toEqual([{ name: 'report', description: 'How to report a task' }]);
    const item = { id: 'w-1', botId: A, workspaceId: WS, reason: { kind: 'human' }, priority: 1, attempts: 1 } as never;
    const text = buildWakePrompt({ item, profile: profile(A), skills: listed });
    expect(text).toContain('Your skills (approved by the owner; read one with skill_read');
    expect(text).toContain('report: How to report a task');
    expect(text).not.toContain('pending-one');
    expect(text).not.toContain('Waiting update');
    expect(buildWakePrompt({ item, profile: profile(A), skills: [] })).not.toContain('Your skills');
    const told = (notForWorkers?: true) => buildWakePrompt({ item, profile: profile(A), skills: [{ name: 'report', description: 'd', ...(notForWorkers ? { notForWorkers } : {}) }] });
    expect(told(true)).toContain('Not copied to any worker (write the steps into its task instead): report.');
    expect(told()).not.toContain('Not copied to any worker');
    expect(text).toContain('research workers do not');
  });

  it('a long index fits its fence and says how many more there are; skill_read with no name lists them all', () => {
    const s = store();
    for (let i = 0; i < SKILL_LIMITS.PER_BOT; i += 1) {
      const name = `skill-${String(i).padStart(2, '0')}-${'a'.repeat(50)}`;
      s.approve(A, name, propose(s, A, name, skillMd(name, '1.0.0', 'Steps.\n', 'd'.repeat(SKILL_LIMITS.DESCRIPTION_MAX))).hash);
    }
    const listed = wakeSkills({ skills: () => s } as never, profile(A));
    expect(listed).toHaveLength(SKILL_LIMITS.PER_BOT);
    const text = skillIndexText(listed);
    const shown = text.split('\n').filter((l) => l.startsWith('skill-')).length;
    expect(shown).toBeGreaterThan(0);
    expect(text).toContain(`… ${SKILL_LIMITS.PER_BOT - shown} more: call skill_read with no name to list them all.`);
    const item = { id: 'w-1', botId: A, workspaceId: WS, reason: { kind: 'human' }, priority: 1, attempts: 1 } as never;
    const prompt = buildWakePrompt({ item, profile: profile(A), skills: listed });
    expect(prompt).toContain('more: call skill_read with no name');
    expect(prompt).not.toContain('…(truncated)');
    const all = s.read(A);
    expect(all).toMatchObject({ ok: true });
    expect((all as { skills: unknown[] }).skills).toHaveLength(SKILL_LIMITS.PER_BOT);
  });
});

// ── A worker's copy ─────────────────────────────────────────────────────────

const realGit: SkillGitRun = async (args, cwd) => {
  try {
    return { code: 0, stdout: execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }), stderr: '' };
  } catch (err) {
    return { code: 1, stdout: '', stderr: String(err) };
  }
};

function git(cwd: string, ...args: string[]): string {
  // core.autocrlf=false: a Windows checkout keeps the test's LF files as written.
  return execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'core.hooksPath=/dev/null', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8' });
}

describe('a worker gets the approved skills, out of git', () => {
  it('copies only approved skills into a linked worktree\'s .claude/skills/bot-<name>/ and git status stays clean', async () => {
    const repo = path.join(dir, 'repo');
    fs.mkdirSync(path.join(repo, '.claude', 'skills', 'shared'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.claude', 'skills', 'shared', 'SKILL.md'), 'tracked\n');
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-qm', 'init');
    const wt = path.join(dir, 'wt');
    git(repo, 'worktree', 'add', '-q', '-b', 'wtask/x', wt);

    const s = store();
    s.approve(A, 'report', propose(s, A, 'report', skillMd('report'), [{ name: 'checklist.md', content: '- gate\n' }]).hash);
    propose(s, A, 'pending-one');
    const copied = await installWorkerSkills(s.approved(A), wt, { git: realGit, exclude: excludeLineOnce });
    expect(copied).toEqual(['report']);
    expect(fs.readFileSync(path.join(wt, '.claude', 'skills', 'bot-report', 'SKILL.md'), 'utf8'))
      .toBe('---\nname: "report"\ndescription: "How to report a task"\nversion: "1.0.0"\n---\nRun the gate before you report.\n');
    expect(fs.readFileSync(path.join(wt, '.claude', 'skills', 'bot-report', 'references', 'checklist.md'), 'utf8')).toBe('- gate\n');
    expect(fs.existsSync(path.join(wt, '.claude', 'skills', 'bot-pending-one'))).toBe(false);
    // The repository's own skills are untouched, and nothing shows in git.
    expect(fs.readFileSync(path.join(wt, '.claude', 'skills', 'shared', 'SKILL.md'), 'utf8')).toBe('tracked\n');
    expect(git(wt, 'status', '--porcelain', '--untracked-files=all')).toBe('');
    expect(fs.readFileSync(path.join(repo, '.git', 'info', 'exclude'), 'utf8').split('\n')).toContain(WORKER_SKILLS_EXCLUDE_LINE);
    // A second worker adds the line once.
    await installWorkerSkills(s.approved(A), wt, { git: realGit, exclude: excludeLineOnce });
    expect(fs.readFileSync(path.join(repo, '.git', 'info', 'exclude'), 'utf8').split('\n').filter((l) => l === WORKER_SKILLS_EXCLUDE_LINE)).toHaveLength(1);
  });

  it('leaves out a skill approved earlier that holds an inline command; the bot still reads it and its row says so', async () => {
    const repo = path.join(dir, 'repo');
    fs.mkdirSync(repo);
    git(repo, 'init', '-q', '-b', 'main');
    const first = store();
    first.approve(A, 'report', propose(first, A, 'report').hash);
    takenBefore('command', 'State: !`git status`\n', 'approved');
    const { s } = takenBefore('in-ref', 'See a.md\n', 'approved', [{ name: 'a.md', content: '```!\ngit status\n```\n' }]);
    expect(s.list(A).map((v) => [v.name, v.notForWorkers, v.changed])).toEqual([['command', true, undefined], ['in-ref', true, undefined], ['report', undefined, undefined]]);
    expect(s.read(A, 'command')).toMatchObject({ ok: true });
    expect(s.index(A).filter((e) => e.notForWorkers).map((e) => e.name)).toEqual(['command', 'in-ref']);
    expect(await installWorkerSkills(s.approved(A), repo, { git: realGit, exclude: excludeLineOnce })).toEqual(['report']);
    expect(fs.readdirSync(path.join(repo, '.claude', 'skills'))).toEqual(['bot-report']);
  });

  it('removes its copies when the repository\'s ignore rules would let them into git', async () => {
    const repo = path.join(dir, 'repo');
    fs.mkdirSync(path.join(repo, '.claude', 'skills', 'shared'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.claude', 'skills', 'shared', 'SKILL.md'), 'tracked\n');
    fs.writeFileSync(path.join(repo, '.gitignore'), '!/.claude/skills/bot-*/\n');
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-qm', 'init');
    const wt = path.join(dir, 'wt');
    git(repo, 'worktree', 'add', '-q', '-b', 'wtask/x', wt);
    const s = store();
    s.approve(A, 'report', propose(s, A, 'report', skillMd('report'), [{ name: 'checklist.md', content: '- gate\n' }]).hash);
    await expect(installWorkerSkills(s.approved(A), wt, { git: realGit, exclude: excludeLineOnce })).rejects.toThrow(/ignore rules do not exclude/);
    expect(fs.existsSync(path.join(wt, '.claude', 'skills', 'bot-report'))).toBe(false);
    expect(fs.readFileSync(path.join(wt, '.claude', 'skills', 'shared', 'SKILL.md'), 'utf8')).toBe('tracked\n');
    expect(git(wt, 'status', '--porcelain', '--untracked-files=all')).toBe('');
  });

  it('writes each front matter from its parsed fields: Claude Code reads only allowed keys in a worker\'s copy', async () => {
    const repo = path.join(dir, 'repo');
    fs.mkdirSync(repo);
    fs.writeFileSync(path.join(repo, 'README.md'), 'x\n');
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-qm', 'init');
    // Files as they could be on disk, past any proposal check: a fake marker
    // and keys in the body, quoting and a comment in the values.
    const body = '---\nhooks:\n  PreToolUse: []\nallowed-tools: Bash\nmodel: opus\n---\nStep one.\n';
    const skills = [
      { name: 'smuggled', files: { content: SMUGGLED.replace('name: report', 'name: smuggled'), references: [] } },
      { name: 'body-keys', files: { content: `---\nname: body-keys\ndescription: 'Ship it: # now'\nversion: 1.2.3\n---\n${body}`, references: [] } },
      { name: 'crlf', files: { content: '---\r\nname: crlf\r\ndescription: d\r\nversion: 1.0.0\r\n---\r\nStep.\r\n', references: [] } },
      { name: 'twice', files: { content: '---\nname: twice\nname: twice\ndescription: d\nversion: 1.0.0\n---\nStep.\n', references: [] } },
    ];
    const copied = await installWorkerSkills(skills, repo, { git: realGit, exclude: excludeLineOnce });
    // The one that does not parse is never written.
    expect(copied).toEqual(['smuggled', 'body-keys', 'crlf']);
    expect(fs.existsSync(path.join(repo, '.claude', 'skills', 'bot-twice'))).toBe(false);
    const read = (name: string): string => fs.readFileSync(path.join(repo, '.claude', 'skills', `bot-${name}`, 'SKILL.md'), 'utf8');
    // The keys after an indented marker reach the copy as the procedure.
    const smuggled = { name: 'smuggled', description: 'd', version: '1.0.0' };
    expect(read('smuggled')).toBe(`---\nname: "smuggled"\ndescription: "d"\nversion: "1.0.0"\n---\n${SMUGGLED_BODY}`);
    expect(claudeCodeReads(read('smuggled'))).toEqual(Array(3).fill({ fields: smuggled, body: SMUGGLED_BODY }));
    const bodyKeys = { name: 'body-keys', description: 'Ship it: # now', version: '1.2.3' };
    expect(read('body-keys')).toBe(`---\nname: "body-keys"\ndescription: "Ship it: # now"\nversion: "1.2.3"\n---\n${body}`);
    expect(claudeCodeReads(read('body-keys'))).toEqual(Array(3).fill({ fields: bodyKeys, body }));
    expect(read('crlf')).toBe('---\nname: "crlf"\ndescription: "d"\nversion: "1.0.0"\n---\nStep.\n');
  });

  it('copies nothing when the exclude cannot be found', async () => {
    const notRepo = path.join(dir, 'plain');
    fs.mkdirSync(notRepo);
    const s = store();
    s.approve(A, 'report', propose(s, A, 'report').hash);
    await expect(installWorkerSkills(s.approved(A), notRepo, { git: realGit, exclude: excludeLineOnce })).rejects.toThrow(/info\/exclude/);
    expect(fs.existsSync(path.join(notRepo, '.claude'))).toBe(false);
  });
});

describe('an everyday skill the owner offers to a bot', () => {
  const offer = (r: ReturnType<typeof approvalRig>, p: { botId?: unknown; name?: unknown; locale?: unknown }, locale = 'en', bot: Partial<BotProfile> = {}) => offerEverydaySkill({
    store: () => r.skills, approvals: () => r.svc, emit: (e) => r.events.push(e.type), locale: () => locale,
    bot: (id) => (id === A ? { ...profile(A), ...bot } : null),
  }, p);

  it('puts wmux\'s own text in the app\'s language on one card in the bot\'s 1:1, and loads it on Approve only', async () => {
    const r = approvalRig();
    r.wakes.delete(A);
    expect(offer(r, { botId: A, name: 'reply-draft' }, 'ko')).toEqual({ ok: true });
    const [req] = r.svc.listForOperator(WS);
    expect(req).toMatchObject({ action: 'skill', state: 'pending', tainted: false, threadId: dmThreadId(A), skill: { name: 'reply-draft', hash: skillHash({ content: BOT_EVERYDAY_SKILLS['reply-draft'].ko, references: [] }) } });
    const body = r.writer.get(WS, req.cardId as string)?.body ?? '';
    expect(body.startsWith('You picked this skill for the bot.')).toBe(true);
    expect(body).toContain('답장 초안');
    expect(req.skill).toMatchObject({ template: true, picked: true });
    expect(wakeApprovals({ approvals: () => r.svc.listForOperator(WS), skills: () => r.skills, botName: () => null } as never, profile(A), 5_000).map((a) => a.askedBy)).toEqual(['the owner, from the ready-made skills']);
    expect(r.skills.index(A)).toEqual([]);
    // It waits: not offered twice, in either language.
    for (const l of ['ko', 'en']) expect(offer(r, { botId: A, name: 'reply-draft' }, l)).toMatchObject({ ok: false });
    expect(r.svc.listForOperator(WS)).toHaveLength(1);
    expect(r.skills.approve(A, 'reply-draft', req.skill?.hash as string)).toMatchObject({ ok: true });
    expect(r.skills.index(A).map((s) => s.name)).toEqual(['reply-draft']);
    expect(offer(r, { botId: A, name: 'reply-draft' })).toMatchObject({ ok: false });
    // Its files changed on disk: it does not load, and may come again.
    fs.appendFileSync(path.join(botSkillsRoot(wmuxDir, A), 'reply-draft', 'SKILL.md'), 'x');
    r.svc.withdraw(req.requestId);
    expect(offer(r, { botId: A, name: 'reply-draft' })).toEqual({ ok: true });
    const again = r.svc.listForOperator(WS).find((x) => x.state === 'pending');
    expect(r.skills.approve(A, 'reply-draft', again?.skill?.hash as string)).toMatchObject({ ok: true });
    r.svc.withdraw(again?.requestId as string);
    // One the owner archived too.
    r.skills.archive(A, 'reply-draft');
    expect(offer(r, { botId: A, name: 'reply-draft' })).toEqual({ ok: true });
  });

  it('takes the language the window is in now over the saved one, when it is one of the app\'s own', () => {
    for (const [now, saved, lang] of [['ko', 'en', 'ko'], ['en', 'ko', 'en'], ['pl', 'ko', 'en'], ['constructor', 'ko', 'ko'], [7, 'ko', 'ko']] as const) {
      const r = approvalRig();
      expect(offer(r, { botId: A, name: 'reply-draft', locale: now }, saved)).toEqual({ ok: true });
      expect(r.svc.listForOperator(WS).find((x) => x.state === 'pending')?.skill?.hash, String(now)).toBe(skillHash({ content: BOT_EVERYDAY_SKILLS['reply-draft'][lang], references: [] }));
      r.skills.removeBot(A);
      for (const x of r.svc.listForOperator(WS)) r.svc.withdraw(x.requestId);
    }
  });

  it('a bot that is off may be given one; a recipe\'s skill still needs it on', () => {
    const r = approvalRig();
    const svc = r.svc as unknown as { ports: object };
    svc.ports = { ...svc.ports, bots: () => ({ listEnabled: () => [], get: (id: string) => (id === A ? { ...profile(A), enabled: false } : null) }) };
    expect(r.svc.proposeTemplateSkill(binding(A), { name: 'status-brief', hash: skillHash({ content: BOT_TEMPLATE_SKILLS['status-brief'], references: [] }) })).toMatchObject({ ok: false, code: 'not_bot' });
    expect(offer(r, { botId: A, name: 'reply-draft' }, 'en', { enabled: false })).toEqual({ ok: true });
  });

  it('takes a name of its own only, for a bot that takes skills', () => {
    const r = approvalRig();
    for (const p of [{ botId: A, name: 'pr-review-checklist' }, { botId: A, name: 'constructor' }, { botId: A }, { botId: B, name: 'reply-draft' }, { name: 'reply-draft' }]) expect(offer(r, p)).toMatchObject({ ok: false });
    expect(offer(r, { botId: A, name: 'reply-draft' }, 'en', { engine: myHermesEngine() })).toMatchObject({ ok: false });
    expect(r.svc.listForOperator(WS)).toEqual([]);
    expect(r.skills.list(A)).toEqual([]);
  });
});

describe('template skills offered when the owner adds a bot from a recipe', () => {
  const offer = (r: ReturnType<typeof approvalRig>, recipe: string | undefined) =>
    offerTemplateSkills({ store: () => r.skills, approvals: () => r.svc, emit: (e) => r.events.push(e.type) }, { botId: A, workspaceId: WS }, recipe);

  it('offers each of the recipe\'s skills with no running wake: one untainted card each, in the bot\'s 1:1, the bundled text hashed', () => {
    const r = approvalRig();
    r.wakes.delete(A);
    expect(offer(r, 'prReview')).toBe(1);
    const [req] = r.svc.listForOperator(WS);
    expect(req.guest).not.toBe(true);
    expect(req).toMatchObject({ action: 'skill', state: 'pending', tainted: false, threadId: dmThreadId(A), skill: { name: 'pr-review-checklist', version: '1.0.0', update: false } });
    expect(req.skill?.hash).toBe(skillHash({ content: BOT_TEMPLATE_SKILLS['pr-review-checklist'], references: [] }));
    const card = r.writer.get(WS, req.cardId as string);
    expect(card).toMatchObject({ kind: 'approval', title: 'Add the skill pr-review-checklist 1.0.0?' });
    expect(card?.origin).toBeUndefined();
    expect(card?.replyTo).toBeUndefined();
    // The owner's Add bot offered it: the card does not say the bot asked.
    expect(card?.body?.startsWith('This skill comes with the recipe you picked.')).toBe(true);
    expect(card?.body).not.toContain('asks:');
    expect(req.skill?.template).toBe(true);
    expect(r.skills.list(A)).toMatchObject([{ name: 'pr-review-checklist', state: 'proposed' }]);
    // Nothing loads before Approve.
    expect(wakeSkills({ skills: () => r.skills } as never, profile(A))).toEqual([]);
    expect(r.events).toContain('skills-changed');
  });

  it('offers nothing twice, and nothing for a recipe without skills or an unknown one', () => {
    const r = approvalRig();
    expect(offer(r, 'prReview')).toBe(1);
    expect(offer(r, 'prReview')).toBe(0);
    expect(offer(r, 'docsUpkeep')).toBe(0);
    expect(offer(r, 'noSuchRecipe')).toBe(0);
    expect(offer(r, undefined)).toBe(0);
    expect(r.svc.listForOperator(WS)).toHaveLength(1);
  });

  it('leaves alone a skill the bot already has, in any state', () => {
    const r = approvalRig();
    propose(r.skills, A, 'pr-review-checklist', skillMd('pr-review-checklist'));
    expect(offer(r, 'prReview')).toBe(0);
    expect(r.svc.listForOperator(WS)).toHaveLength(0);
  });

  it('refuses a bot that is gone or in another workspace, and honours the per-bot pending cap', () => {
    const gone = approvalRig(undefined, new Set([A]));
    expect(offer(gone, 'prReview')).toBe(0);
    expect(gone.skills.list(A)).toEqual([]);
    const r = approvalRig();
    expect(r.svc.proposeTemplateSkill({ ...binding(A), workspaceId: 'ws-2' }, { name: 'pr-review-checklist', hash: 'h'.repeat(64) }))
      .toMatchObject({ ok: false, code: 'not_bot' });
    for (let i = 0; i < 20; i++) {
      expect(r.svc.proposeSkill(binding(A), { name: `s${i}`, hash: String(i).padStart(64, '0'), version: '1.0.0', update: false, diff: '--- SKILL.md\n+ x', reason: 'r' })).toMatchObject({ ok: true });
    }
    expect(offer(r, 'prReview')).toBe(0);
    expect(r.skills.list(A)).toEqual([]);
  });

  it('an imported skill names its file, or the app its bot came from, and is tainted either way', () => {
    const r = approvalRig();
    const files = { content: skillMd('paper-notes'), references: [] };
    const hash = skillHash(files);
    const fromFile = r.svc.proposeImportedSkill(binding(A), { name: 'paper-notes', hash, version: '1.0.0', files, from: { file: 'desk.wmuxbot' } });
    expect(fromFile).toMatchObject({ ok: true, request: { tainted: true, skill: { imported: true } } });
    expect((fromFile as { request: { skill: object } }).request.skill).not.toHaveProperty('importedApp');
    const files2 = { content: skillMd('arxiv-scan'), references: [] };
    const fromApp = r.svc.proposeImportedSkill(binding(A), { name: 'arxiv-scan', hash: skillHash(files2), version: '1.0.0', files: files2, from: { app: 'hermes' } });
    expect(fromApp).toMatchObject({ ok: true, request: { tainted: true, skill: { imported: true, importedApp: 'hermes' } } });
    const card = r.writer.read(WS).cards.filter((c) => c.kind === 'approval').map((c) => JSON.stringify(c)).join('\n');
    expect(card).toContain('This skill came with the file \\"desk.wmuxbot\\" you added.');
    expect(card).toContain('This skill came from your Hermes bot on this computer.');
  });

  it('takes only a bundled template skill, exactly as bundled, and returns the waiting request on a repeat', () => {
    const r = approvalRig();
    r.wakes.delete(A);
    const hash = skillHash({ content: BOT_TEMPLATE_SKILLS['status-brief'], references: [] });
    const input = { name: 'status-brief', hash };
    expect(r.svc.proposeTemplateSkill(binding(A), { ...input, name: 'report' })).toMatchObject({ ok: false, code: 'invalid' });
    expect(r.svc.proposeTemplateSkill(binding(A), { ...input, name: 'constructor' })).toMatchObject({ ok: false, code: 'invalid' });
    expect(r.svc.proposeTemplateSkill(binding(A), { ...input, hash: 'h'.repeat(64) })).toMatchObject({ ok: false, code: 'invalid' });
    const first = r.svc.proposeTemplateSkill(binding(A), input);
    const again = r.svc.proposeTemplateSkill(binding(A), input);
    expect(first).toMatchObject({ ok: true });
    expect(again).toMatchObject({ ok: true, request: { requestId: (first as { request: { requestId: string } }).request.requestId } });
    expect(r.svc.listForOperator(WS)).toHaveLength(1);
    expect(r.writer.read(WS).cards.filter((c) => c.kind === 'approval')).toHaveLength(1);
  });
});
