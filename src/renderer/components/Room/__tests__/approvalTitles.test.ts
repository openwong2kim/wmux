// The approval titles main writes in English (main/factory/approvals.ts), in
// the reader's language on the card: the whole title or none of it.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { RoomCard } from '../../../../shared/room';
import { loadLocale, setLocale, t } from '../../../i18n';
import { ownerCardText, wordedCard } from '../roomFormat';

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

describe('an approval title main writes', () => {
  it('is still what main writes', () => {
    const main = readFileSync(path.join(__dirname, '../../../../main/factory/approvals.ts'), 'utf8');
    for (const said of [
      '`Publish release ${act.tagName} of ${fullName} at ${at} — publishes a release, cannot be undone`',
      '`Push tag ${act.tagName} to ${fullName} at ${at} — starts its release workflow, cannot be undone`',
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
    // A tag is no template.
    expect(shown(RELEASE.replace('v1.2.3', '{repo}')).title).toContain('{repo}');
  });
});
