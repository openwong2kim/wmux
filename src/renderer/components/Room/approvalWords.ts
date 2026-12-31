// The titles and sentences main writes on an approval card (main/factory/
// approvals.ts), found by their exact English and shown in the app's language.
// One that differs in anything is not known here and stays as main wrote it:
// never half translated. What they name (a repository, a tag, a commit, a
// login, a number) is carried over as it is.
type T = (key: string, vars?: Record<string, string | number>) => string;

/** A workflow's path as main reads it (releaseAct.ts readWorkflows): a file's
 *  name may hold a space or a comma, never a slash. */
const YML = '\\.[yY][aA]?[mM][lL]';
const WORKFLOW = `\\.github/workflows/[^/]+${YML}`;

/** What each name in a sentence may be. None can hold the words around it. */
const NAMES: Readonly<Record<string, string>> = {
  tag: '\\S+', repo: '\\S+', branch: '\\S+', version: '\\S+', sha: '[0-9a-f]{7}', login: '[\\w.-]+', secs: '\\d+',
  count: '\\d+', hidden: '\\d+', total: '\\d+',
  pr: '(?:PR #|MR !)\\d+', issue: 'issue #\\d+', what: '(?:PR #|MR !|issue #)\\d+',
  workflow: WORKFLOW, workflows: `${WORKFLOW}(?:, ${WORKFLOW})+`,
};

const TITLES: Readonly<Record<string, string>> = {
  releaseNow: 'Publish release {tag} of {repo} at {sha} — publishes a release, cannot be undone',
  releaseTag: 'Push tag {tag} to {repo} at {sha} — starts its release workflow, cannot be undone',
  edit: 'Let Hermes make this edit?',
  command: 'Let Hermes run this command?',
};

/** Titles that name the commit after what they are about, or none:
 *  "Merge PR #3 at abc1234?". */
const ASKED: Readonly<Record<string, string>> = {
  merge: 'Merge {pr}',
  closePr: 'Close {pr}',
  closeIssue: 'Close {issue}',
  commentPr: 'Comment on {pr}',
  commentIssue: 'Comment on {issue}',
  openIssue: 'Open an issue on {repo}',
  pushDefault: 'Push to the default branch of {repo}',
  release: 'Publish a release of {repo}',
};

const LINES: Readonly<Record<string, string>> = {
  publish: "Approve publishes this release on GitHub as @{login}, {secs} s after you approve (Undo until then). A published release and its tag cannot be taken back by wmux. On a repository whose workflows run on a tag push (wmux's own builds installers and publishes to WinGet and Chocolatey), this starts them.",
  prerelease: 'Prerelease, never Latest.',
  latest: 'Marked Latest.',
  latestByWorkflow: 'The workflow decides whether it is marked Latest.',
  pushTag: "Approve pushes the tag {tag} at {sha} as @{login}, {secs} s after you approve (Undo until then); the workflow {workflow} runs on it and builds and publishes the release (wmux's own builds installers and publishes to WinGet and Chocolatey). A pushed tag cannot be taken back by wmux.",
  pushTagMany: "Approve pushes the tag {tag} at {sha} as @{login}, {secs} s after you approve (Undo until then); the workflows {workflows} run on it and builds and publishes the release (wmux's own builds installers and publishes to WinGet and Chocolatey). A pushed tag cannot be taken back by wmux.",
  atHead: 'Default branch {branch}: {sha} is its head.',
  behindOne: 'Default branch {branch}: {sha} is 1 commit behind its head.',
  behind: 'Default branch {branch}: {sha} is {count} commits behind its head.',
  checksPassed: 'Checks on {sha}: passed.',
  checksFailed: 'Checks on {sha}: one did not pass; approving now is refused, and the bot asks again once they pass.',
  checksRunning: 'Checks on {sha}: still running; approving now is refused, and the bot asks again once they pass.',
  checksNone: 'Checks on {sha}: none.',
  checksNotStarted: 'Checks on {sha}: its push CI has not run yet; approving now is refused, and the bot asks again once it passes.',
  checksMayNever: 'Checks on {sha}: its push CI has not run yet (a commit behind the head may never run it); approving now is refused, and the bot asks again once it passes.',
  version: 'package.json version: {version}.',
  blocksRelease: "The blocks are the tag, the commit, the release's title, its notes, and release or prerelease.",
  blocksWorkflow: 'The blocks are the tag, the commit, and the workflow it starts.',
  blocksWorkflows: 'The blocks are the tag, the commit, and the workflows it starts.',
  signedMayNotes: "This bot's conversation may hold something from an app you are signed in to: check that the title and notes share none of it.",
  signedNotes: "This bot's conversation holds data from a task you signed in to: check that the title and notes share none of it.",
  signedMayText: "This bot's conversation may hold something from an app you are signed in to: check that the text shares none of it.",
  signedText: "This bot's conversation holds data from a task you signed in to: check that the text shares none of it.",
  comment: "Approve to post this comment on {what} as @{login}, {secs} s after you approve (Undo until then). It is public and stays under your name. Its last line is wmux's marker; GitHub does not show it.",
  openIssue: "Approve to open this issue on {repo} as @{login}, {secs} s after you approve (Undo until then): the first block is its title, the second its body. The body's last line is wmux's marker; GitHub does not show it.",
  closeDone: 'Approve to close {what} as completed as @{login}, {secs} s after you approve (Undo until then).',
  closeNotPlanned: 'Approve to close {what} as not planned as @{login}, {secs} s after you approve (Undo until then).',
  closePr: 'Approve to close {what} without merging as @{login}, {secs} s after you approve (Undo until then). It can be reopened; its branch stays.',
  onGithub: '{what} on GitHub:',
  recordsOnly: 'wmux records your answer; it does not carry this act out yet.',
  hermesEdit: 'Approve to let it make this edit once; Deny refuses it. No answer in a few minutes refuses it too.',
  hermesCommand: 'Approve to let it run this once; Deny refuses it. No answer in a few minutes refuses it too.',
  hermesEditUnsaid: 'Hermes did not say what it would change.',
  hermesCommandUnsaid: 'Hermes said no more than this.',
  hermesAlso: 'Given with it:',
  hermesFiles: 'Files it changes:',
  hermesLong: 'This edit is too long to show here: {hidden} of its {total} lines are not shown. Approve makes all of it.',
  hermesFirst: 'First {count} lines:',
  hermesLast: 'Last {count} lines:',
};

/** The workflows an act also starts, and by what. */
const ALSO = new RegExp(`^(.+${YML}) also runs (.+)\\.$`);
const ALSO_ON: ReadonlyMap<string, string> = new Map([
  ['on this tag push', 'alsoPush'], ['when the tag is created', 'alsoCreate'], ['when the release is published', 'alsoPublish'],
]);

type Known = ReadonlyArray<readonly [string, RegExp]>;
const known = (sentences: Readonly<Record<string, string>>, end = ''): Known => Object.entries(sentences).map(([key, said]) => [
  key,
  new RegExp(`^${said.split(/\{(\w+)\}/).map((part, i) => (i % 2 === 1 ? `(?<${part}>${NAMES[part]})` : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))).join('')}${end}$`),
]);
const TITLE_RES = known(TITLES);
const ASKED_RES = known(ASKED, `(?: at (?<at>${NAMES.sha}))?\\?`);
const LINE_RES = known(LINES);

function find(list: Known, text: string): { key: string; names: Record<string, string> } | null {
  for (const [key, re] of list) {
    const m = re.exec(text);
    if (m) return { key, names: { ...m.groups } };
  }
  return null;
}

/** "issue #5" in the app's language; a PR, an MR and a repository as they are. */
const named = (what: string, t: T): string => (what.startsWith('issue #') ? t('room.approval.title.issue', { number: what.slice('issue #'.length) }) : what);

/** An approval card's title in the app's language, or null. */
export function approvalTitle(title: string, t: T): string | null {
  const whole = find(TITLE_RES, title);
  if (whole) return t(`room.approval.title.${whole.key}`, whole.names);
  const asked = find(ASKED_RES, title);
  if (!asked) return null;
  const { at, pr, issue, repo } = asked.names;
  const what = named(pr ?? issue ?? repo, t);
  return t(`room.approval.title.${asked.key}`, { what: at ? t('room.approval.title.at', { what, sha: at }) : what });
}

/** One of main's own sentences under it in the app's language, or null. */
export function approvalLine(line: string, t: T): string | null {
  const also = ALSO.exec(line);
  if (also) {
    // Main joins them as "a", "a and b" or "a, b and c".
    const on = also[2].split(/, | and /);
    if (on.some((o) => !ALSO_ON.has(o)) || also[2] !== [on.slice(0, -1).join(', '), on[on.length - 1]].filter(Boolean).join(' and ')) return null;
    const words = on.map((o) => t(`room.approval.line.${ALSO_ON.get(o)}`));
    const last = words.pop() as string;
    return t('room.approval.line.also', { path: also[1], when: words.length > 0 ? t('room.approval.line.alsoAnd', { first: words.join(t('room.approval.ruleNeedsJoin')), last }) : last });
  }
  const m = find(LINE_RES, line);
  return m && t(`room.approval.line.${m.key}`, { ...m.names, ...(m.names.what ? { what: named(m.names.what, t) } : {}) });
}
