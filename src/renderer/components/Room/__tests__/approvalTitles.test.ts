// The approval titles and sentences main writes in English (main/factory/
// approvals.ts), in the reader's language on the card: each whole or not at all.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { actCardLines, nativeToolLines, releaseCardLines, releaseCardTitle } from '../../../../main/factory/approvals';
import type { ApprovalReleaseAct } from '../../../../shared/botApproval';
import type { RoomCard } from '../../../../shared/room';
import { loadLocale, setLocale, t } from '../../../i18n';
import { ASKED_WHY, ownerCardText, wordedCard } from '../roomFormat';

const LOCALES = ['en', 'ko', 'pl', 'zh'] as const;
beforeAll(async () => { for (const l of LOCALES) await loadLocale(l); });
afterEach(() => setLocale('en'));

const card = (title: string, body = 'Kai asks: Tests pass.\n\nApprove to do it.', kind: RoomCard['kind'] = 'approval') => ({ kind, title, body, actor: { kind: 'bot' as const, workspaceId: 'w1', botId: 'bot-0000000a' } });
const shown = (title: string, body?: string) => ownerCardText(card(title, body), [], undefined, t);

const RELEASE = 'Publish release v1.2.3 of acme/api at abc1234 — publishes a release, cannot be undone';
const TAG = 'Push tag v1.2.3 to acme/api at abc1234 — starts its release workflow, cannot be undone';
/** Each title with what must stay in it as main wrote it. */
const TITLES: ReadonlyArray<readonly [string, readonly string[]]> = [
  [RELEASE, ['v1.2.3', 'acme/api', 'abc1234']],
  [TAG, ['v1.2.3', 'acme/api', 'abc1234']],
  ['Merge PR #3 at abc1234?', ['PR #3', 'abc1234']],
  ['Merge MR !12?', ['MR !12']],
  ['Close PR #4?', ['PR #4']],
  ['Close issue #5?', ['#5']],
  ['Comment on PR #4?', ['PR #4']],
  ['Comment on issue #5?', ['#5']],
  ['Open an issue on github.com/acme/api?', ['github.com/acme/api']],
  ['Push to the default branch of github.com/acme/api at abc1234?', ['github.com/acme/api', 'abc1234']],
  ['Publish a release of github.com/acme/api?', ['github.com/acme/api']],
  ['Let Hermes make this edit?', ['Hermes']],
  ['Let Hermes run this command?', ['Hermes']],
];

const release = (over: Partial<ApprovalReleaseAct> = {}): ApprovalReleaseAct => ({
  kind: 'release', mode: 'release', tagName: 'v1.2.3', targetSha: 'abc1234'.padEnd(40, '0'), defaultBranch: 'main', title: 'One', notes: 'Notes', prerelease: false, workflows: [], draft: false, ...over,
});

describe('an approval title main writes', () => {
  it('is still what main writes', () => {
    expect([releaseCardTitle(release(), 'acme/api'), releaseCardTitle(release({ mode: 'workflow' }), 'acme/api')]).toEqual([RELEASE, TAG]);
    const main = readFileSync(path.join(__dirname, '../../../../main/factory/approvals.ts'), 'utf8');
    for (const said of [
      "`${ACTION_TITLE[r.action]} ${subject(r)}${r.headSha ? ` at ${r.headSha.slice(0, 7)}` : ''}?`",
      "merge: 'Merge',", "push_default: 'Push to the default branch of',", "issue_create: 'Open an issue on',", "issue_close: 'Close',",
      "comment: 'Comment on',", "release: 'Publish a release of',", "pr_close: 'Close',",
      "'Let Hermes make this edit?'", "'Let Hermes run this command?'", '`MR !${n}` : `PR #${n}`', '`issue #${r.issueNumber}`',
    ]) expect(main).toContain(said);
  });

  it.each(LOCALES)('reads in %s, with the repository, the tag, the commit and the number as they are', (locale) => {
    setLocale(locale);
    for (const [title, kept] of TITLES) {
      const got = shown(title).title;
      if (locale === 'en') expect(got).toBe(title);
      else expect(got).not.toBe(title);
      expect(got).not.toMatch(/room\.approval|[{}]/);
      for (const part of kept) expect(got, title).toContain(part);
    }
  });

  it.each([['en', 'cannot be undone'], ['ko', '되돌릴 수 없어요'], ['pl', 'nie można tego cofnąć'], ['zh', '无法撤销']] as const)('says in %s that a release cannot be undone', (locale, words) => {
    setLocale(locale);
    for (const title of [RELEASE, TAG]) expect(shown(title).title).toContain(words);
  });

  it('is shown as main wrote it, the whole card, when it is not exactly one of them', () => {
    setLocale('ko');
    for (const title of [
      `${RELEASE}.`, RELEASE.replace(', cannot be undone', ''), RELEASE.slice(0, -1), RELEASE.replace('abc1234', 'abc12345'), RELEASE.replace('v1.2.3', 'v1 2'),
      TAG.replace('—', '-'), `Now ${TAG}`, `${TAG}\nand more`,
      'Merge PR #3', 'Merge PR #3 at abc?', 'Merge PR #3 and PR #4?', 'Close acme/api?', 'Open an issue on two words?', 'Let Hermes make this edit? Yes',
    ]) expect(shown(title), title).toEqual({ title, body: card('').body });
    // Only an approval card's: a bot's own words that read alike stay its own.
    expect(wordedCard(card(RELEASE, undefined, 'proposal'), t)).toBeNull();
  });

  it('comes with "<bot> asks:" in the same language, the reason and the rest as written', () => {
    setLocale('ko');
    expect(shown(RELEASE, 'Kai asks: Tests pass.\n\n```wmux-payload\nKai asks: x\n```').body).toBe('Kai의 요청: Tests pass.\n\n```wmux-payload\nKai asks: x\n```');
    // Also when it reads like one of main's own reasons.
    for (const why of ASKED_WHY.keys()) expect(shown(RELEASE, `Kai asks: ${why}`).body).toBe(`Kai의 요청: ${why}`);
    // A tag is no template.
    expect(shown(RELEASE.replace('v1.2.3', '{repo}')).title).toContain('{repo}');
  });
});

describe('the sentences main writes under it', () => {
  const PAYLOAD = 'Approve to post this. Marked Latest.\nMarked Latest.';
  const facts = { behindBy: 0, checks: 'passed' as const, version: '1.2.3', alsoRuns: [] };
  const lines = (act: ApprovalReleaseAct, over: object = {}, signedIn: boolean | 'maybe' = false) => releaseCardLines(act, [PAYLOAD], { login: 'octo-cat', facts: { ...facts, ...over }, signedIn });
  const tagged = (workflows: string[]) => release({ mode: 'workflow', workflows });
  const TWO = ['.github/workflows/a.yml', '.github/workflows/b.yml'];
  const act = (a: object) => actCardLines({ title: 'Its title', ...a } as never, [PAYLOAD], { login: 'octo-cat', repoKey: 'github.com/acme/api', signedIn: 'maybe' });
  const hermes = (ask: object, room = 8_000) => nativeToolLines(ask as never, room) ?? [];
  /** Every sentence there is, from main's own functions. */
  const CARDS: ReadonlyArray<readonly [string, readonly string[]]> = [
    [RELEASE, lines(release())],
    [RELEASE, lines(release({ prerelease: true }), { behindBy: 1, checks: 'failed', alsoRuns: [{ path: TWO[0], on: ['tag-push'] }, { path: TWO[1], on: ['tag-push', 'tag-create'] }, { path: 'c.yml', on: ['tag-push', 'tag-create', 'release-published'] }] }, true)],
    [RELEASE, lines(release(), { behindBy: 7, checks: 'not-started' }, 'maybe')],
    [TAG, lines(tagged(TWO.slice(0, 1)), { checks: 'running' })],
    [TAG, lines(tagged(TWO), { checks: 'none' })],
    // A file's name may hold a space or a comma.
    [TAG, lines(tagged(['.github/workflows/release ci, all.yml']), { alsoRuns: [{ path: '.github/workflows/also runs, too.YAML', on: ['tag-push', 'tag-create'] }] })],
    [TAG, lines(tagged(['.github/workflows/a, b.yml', '.github/workflows/c d.yaml']))],
    [TAG, lines(tagged(TWO), { checks: 'not-started' })],
    ['Comment on PR #4?', act({ kind: 'comment', target: 'pr', number: 4 })],
    ['Comment on issue #5?', act({ kind: 'comment', target: 'issue', number: 5 })],
    ['Open an issue on github.com/acme/api?', act({ kind: 'issue_create' })],
    ['Close issue #5?', act({ kind: 'issue_close', number: 5, stateReason: 'completed' })],
    ['Close issue #5?', act({ kind: 'issue_close', number: 5, stateReason: 'not_planned' })],
    ['Close PR #4?', act({ kind: 'pr_close', number: 4 })],
    ['Push to the default branch of github.com/acme/api?', ['wmux records your answer; it does not carry this act out yet.']],
    ['Let Hermes run this command?', hermes({ title: 'Run', kind: 'command', text: 'ls', also: 'why' })],
    ['Let Hermes run this command?', hermes({ title: 'Run', kind: 'command', text: '' })],
    ['Let Hermes make this edit?', hermes({ title: 'Edit', kind: 'edit', text: '' })],
    ['Let Hermes make this edit?', hermes({ title: 'Edit', kind: 'edit', text: Array.from({ length: 400 }, (_, i) => `line ${i} ${'x'.repeat(40)}`).join('\n'), files: ['/w/a.ts'] })],
  ];
  /** The lines outside the blocks, and the blocks. */
  const parts = (body: string): { said: string[]; blocks: string } => {
    const said: string[] = [];
    const blocks: string[] = [];
    let inside = false;
    for (const line of body.split('\n')) {
      if (line.startsWith('```')) { inside = !inside; blocks.push(line); } else (inside ? blocks : said).push(line);
    }
    return { said: said.filter(Boolean), blocks: blocks.join('\n') };
  };
  const bodyOf = (own: readonly string[]) => ['Kai asks: Marked Latest.', ...own].join('\n');

  it('read as before in English', () => {
    for (const [title, own] of CARDS) {
      expect(own.length, title).toBeGreaterThan(0);
      expect(shown(title, bodyOf(own)).body).toBe(bodyOf(own));
    }
  });

  it.each(['ko', 'pl', 'zh'] as const)('are all in %s, the blocks and the reason as written', (locale) => {
    setLocale(locale);
    for (const [title, own] of CARDS) {
      const was = parts(bodyOf(own));
      const got = parts(shown(title, bodyOf(own)).body);
      expect(got.blocks).toBe(was.blocks);
      expect(got.said).toHaveLength(was.said.length);
      expect(got.said[0]).toContain('Marked Latest.');
      got.said.forEach((line, i) => {
        expect(line, was.said[i]).not.toBe(was.said[i]);
        expect(line).not.toMatch(/room\.approval|\{\w+\}/);
        // What a sentence names stays: the login, the commit, a path, a PR, each number.
        for (const name of was.said[i].match(/@[\w-]+|\babc1234\b|\bv1\.2\.3\b|[\w./]+\.yml|PR #\d+|github\.com\/acme\/api|\b\d+\b/g) ?? []) expect(line, was.said[i]).toContain(name);
      });
    }
  });

  it.each([['ko', '되돌릴 수 없어요'], ['pl', 'nie może cofnąć'], ['zh', '无法撤销']] as const)('keep in %s that wmux cannot take it back', (locale, words) => {
    setLocale(locale);
    expect(shown(RELEASE, bodyOf(lines(release()))).body).toContain(words);
    expect(shown(TAG, bodyOf(lines(tagged(TWO)))).body).toContain(words);
  });

  it('are in the app\'s language whatever the text to be published holds', () => {
    setLocale('ko');
    const text = ['Now:', ...ASKED_WHY.keys(), 'Marked Latest.'].join('\n');
    const own = actCardLines({ kind: 'comment', target: 'pr', number: 4, title: 'Its title' } as never, [text], { login: 'octo-cat', repoKey: 'github.com/acme/api', signedIn: false });
    const got = shown('Comment on PR #4?', bodyOf(own));
    expect(got.title).not.toBe('Comment on PR #4?');
    expect(got.body).not.toContain('Approve to post');
    expect(got.body).toContain(`\n${text}\n`);
  });

  it('name each workflow whole, spaces and commas too', () => {
    setLocale('ko');
    const names = ['.github/workflows/a, b.yml', '.github/workflows/c d.yaml'];
    expect(shown(TAG, bodyOf(lines(tagged(names)))).body).toContain(names.join(', '));
    expect(shown(TAG, bodyOf(lines(tagged(names.slice(0, 1))))).body).toContain(names[0]);
  });

  it('stay as main wrote them when they differ in anything, and under a title that is not known', () => {
    setLocale('ko');
    const own = lines(release());
    for (const line of [...own.filter((l) => l.startsWith('Approve publishes')).flatMap((l) => [`${l} `, l.replace('cannot', 'can'), l.replace('@octo-cat', 'octo-cat'), l.replace('10 s', 'ten s')]),
      'marked latest.', 'Marked Latest. Really.', 'Checks on abc1234: fine.', 'c.yml also runs on this tag push and when the tag is created and when the release is published.', 'c.yml also runs at night.', 'Close issue #5?']) {
      expect(shown(RELEASE, `Kai asks: x\n${line}`).body.split('\n').slice(1).join('\n').trim(), line).toBe(line.trim());
    }
    const cut = `${RELEASE.slice(0, -4)}…`;
    expect(shown(cut, bodyOf(own))).toEqual({ title: cut, body: bodyOf(own) });
  });
});
