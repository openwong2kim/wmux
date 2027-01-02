// What scripts/claude-dialogs-weekly.mjs decides: do wmux's readers know the
// dialogs the newest Claude Code draws, and what goes into the one issue.
//
// The readers are handed in (the daemon's own, src/daemon/approvals), and so is
// the `gh(args) => { status, stdout, stderr }` runner, so the tests need neither
// a build nor GitHub. The issue holds fixed words, case names and screens as
// shapes (askScreenShape), never a screen's text: a bot reads it.

export const ISSUE_TITLE = 'Claude Code draws a dialog wmux does not read';
export const ISSUE_LABEL = 'claude-dialogs';
const SHAPE_ROWS = 24;

/** What in frame `i` of an AskUserQuestion run the daemon would not take, or null. */
function questionProblem(run, i, readers) {
  const { screen, key } = run.frames[i];
  const { questions } = readers.claudeQuestionsForm({ tool_input: { questions: run.questions } });
  const picker = readers.parseAskPicker(screen);
  if (i === 0) return readers.askPickerUntouched(picker, questions) ? null : 'the question as it is drawn';
  if (key === '\x1b') return !readers.askPickerOnScreen(screen) && readers.askDeclinedOnScreen(screen) ? null : 'the report after Cancel';
  // What the daemon waits for after its key `i`, as its own driver says.
  const step = readers.askAnswerSteps(questions, run.answers)[i - 1];
  if (step?.key !== key) return 'the keys the daemon types are others';
  if (step.expect.view !== 'closed' && step.expect.view !== 'review-or-closed') {
    return readers.askScreenMeets(picker, step.expect, questions, run.answers) ? null : `the ${step.expect.view} after a key`;
  }
  if (readers.askPickerOnScreen(screen)) return 'the question is still up after the last key';
  return readers.answersConfirmed(screen, readers.askConfirmBaseline(run.frames[i - 1].screen), questions, run.answers) ? null : 'the report of the answer';
}

/** The same for a plan or a permission dialog. */
function dialogProblem(run, i, readers) {
  const { screen } = run.frames[i];
  const asker = run.agent?.at(-1); // a background agent's own call
  const { tool, input } = asker ?? run.calls.at(-1);
  if (tool === 'ExitPlanMode') {
    const plan = readers.parsePlanPrompt(screen, { cols: run.cols });
    return plan?.active && plan.plan.approve && plan.plan.feedback ? null : 'the plan';
  }
  const parsed = readers.parseTerminalPrompt(screen, { cols: run.cols });
  if (!parsed?.active) return 'not taken for an open dialog';
  // The screen does not spell these calls: they are never answered from afar.
  if (tool === 'Edit' || tool === 'Write') return null;
  const call = { name: tool, command: input.command ?? input.url ?? input.query ?? input.file_path, description: input.prompt ?? input.description };
  if (!readers.dialogMatchesToolCall(parsed, call, { topCut: !parsed.topRuleFound })) return 'does not match its own call';
  if (asker && parsed.topRuleFound && !readers.titleFromSubagent(parsed.title)) return 'does not say that an agent asks';
  if (!readers.terminalPromptAnswerability(parsed).answerable) return 'no plain Yes';
  if (screen.some((row) => row.includes('Claude Code will automatically')) && parsed.autoDenyRemainingMs === undefined) return 'the countdown';
  return null;
}

/**
 * One run of the capture script: `read`, `unknown` (the dialog is up and a
 * reader does not know it, or none was recognised) or `not-drawn` (it says
 * nothing about a dialog).
 */
export function judgeRun(run, readers) {
  const name = `${run.case}${run.run ? ` ${run.run}` : ''}, ${run.cols} columns`;
  const unknown = (why, screen) => ({ name, state: 'unknown', why, shape: readers.askScreenShape(screen, SHAPE_ROWS) });
  if (run.failed) {
    // Only a call Claude took and did not go on from can have a dialog up.
    if (run.failed === 'dialog' && run.called && !run.answered && !run.exited) return unknown('no dialog was recognised', run.screen);
    const why = run.exited ? 'Claude ended'
      : run.failed === 'unfinished' ? 'the check was cut short'
        : run.failed === 'start' ? 'Claude did not start'
          : run.failed === 'dialog' ? (run.answered ? 'Claude did not ask' : 'Claude did not take the call') : 'the screen did not settle';
    return { name, state: 'not-drawn', why };
  }
  for (let i = 0; i < run.frames.length; i++) {
    const why = run.questions ? questionProblem(run, i, readers) : dialogProblem(run, i, readers);
    if (why) return unknown(i === 0 ? why : `${why} (key ${i})`, run.frames[i].screen);
  }
  return { name, state: 'read' };
}

/**
 * The cases to draw once more before they count, since a slow runner can spoil
 * a screen: every one with a run that did not read. Not one the check was cut
 * short before, and none at all when nothing was drawn.
 */
export function casesToRepeat(runs, readers) {
  const judged = runs.map((run) => ({ run, state: judgeRun(run, readers).state }));
  if (judged.every(({ state }) => state === 'not-drawn')) return [];
  return [...new Set(judged.filter(({ run, state }) => state !== 'read' && run.failed !== 'unfinished').map(({ run }) => run.case))];
}

/**
 * The whole set. With no dialog at all the program did not work with the
 * stand-in, which says nothing about its dialogs: `not-started`.
 */
export function judgeAll(version, runs, readers) {
  const judged = runs.map((run) => judgeRun(run, readers));
  if (judged.every((run) => run.state === 'not-drawn')) {
    return { version, state: 'not-started', reason: 'it drew none of the dialogs', runs: [] };
  }
  return { version, state: judged.some((run) => run.state === 'unknown') ? 'unknown' : 'read', runs: judged };
}

/** Fixed words and shapes only reach GitHub; anything else is replaced. */
const plain = (value) => String(value ?? '').replace(/[^\p{L}\p{N} .,:;+_()❯─☐☒✔⏺│●→←⎿↓·-]/gu, '?').slice(0, 900);

const listed = (runs, state) => runs.filter((run) => run.state === state)
  .map((run) => `- **${plain(run.name)}**: ${plain(run.why)}${run.shape ? `\n  \`${plain(run.shape)}\`` : ''}`);

/** The run's summary, and the issue's body while something is unknown. */
export function render(result, url) {
  const version = plain(result.version || 'unknown version');
  if (result.state === 'not-started') return `Claude Code ${version} could not be checked: ${plain(result.reason)}. This says nothing about its dialogs.\n`;
  const unknown = listed(result.runs, 'unknown');
  const missing = listed(result.runs, 'not-drawn');
  return [
    unknown.length > 0
      ? `Claude Code ${version} draws ${unknown.length} of ${result.runs.length} dialogs in a way wmux does not read. Until it does, they can only be answered at the computer.`
      : `wmux reads all ${result.runs.length - missing.length} dialogs Claude Code ${version} drew.`,
    ...(unknown.length > 0 ? ['', 'Each with what was not read and the end of the screen as shapes (`indent:first character:length`):', '', ...unknown] : []),
    ...(missing.length > 0 ? ['', 'Not drawn, so not checked:', '', ...missing] : []),
    '',
    ...(url ? [`Run: ${url} (the screens are its artifact \`claude-dialogs\`)`, ''] : []),
    'To draw them yourself: `src/daemon/approvals/__tests__/fixtures/terminal-prompts/KEYS.md`.',
    '',
  ].join('\n');
}

/**
 * The one issue: opened or rewritten while a dialog is unknown, closed once the
 * newest version is read whole. Left alone when the version could not be
 * checked or some dialog was not drawn. Returns what was done.
 */
export function report(gh, { result, url, repo }) {
  const run = (args) => {
    const out = gh(['issue', ...args, '-R', repo]);
    if (out.status !== 0) throw new Error(`gh issue ${args[0]} failed: ${(out.stderr || '').trim()}`);
    return out.stdout;
  };
  if (!/^\d+\.\d+\.\d+$/.test(result.version ?? '') || result.state === 'not-started') return 'not checked: the issue stays as it is';
  const open = JSON.parse(run(['list', '--state', 'open', '--search', `"${ISSUE_TITLE}" in:title`, '--json', 'number,title,author', '--limit', '50']) || '[]')
    // Anyone can open an issue with this title: only the workflow's own counts.
    .filter((issue) => issue.title === ISSUE_TITLE && issue.author?.is_bot)
    .sort((a, b) => a.number - b.number)[0];
  const body = render(result, url);
  if (result.state === 'unknown') {
    if (open) {
      run(['edit', String(open.number), '--body', body]);
      return `updated #${open.number}`;
    }
    // It may exist already; the create below decides, without it if need be.
    gh(['label', 'create', ISSUE_LABEL, '-R', repo, '--color', 'FBCA04', '--description', 'A Claude Code version draws a dialog wmux does not read']);
    const create = (label) => gh(['issue', 'create', '-R', repo, '--title', ISSUE_TITLE, ...label, '--body', body]);
    let out = create(['--label', ISSUE_LABEL]);
    if (out.status !== 0) out = create([]);
    if (out.status !== 0) throw new Error(`gh issue create failed: ${(out.stderr || '').trim()}`);
    return `opened ${out.stdout.trim()}`;
  }
  if (!open || result.runs.some((r) => r.state !== 'read')) return 'nothing to report';
  run(['close', String(open.number), '--comment', `wmux reads every dialog of Claude Code ${result.version} again: ${url}`]);
  return `closed #${open.number}`;
}
