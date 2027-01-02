// The weekly look at the newest Claude Code's dialogs (scripts/claude-dialogs-weekly.mjs):
// what counts as read, unknown or not checked, and what becomes of the one issue.
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as askPicker from '../../src/daemon/approvals/askPicker';
import * as terminalPrompt from '../../src/daemon/approvals/terminalPromptParse';
import { claudeQuestionsForm } from '../../src/daemon/approvals/askUserQuestion';
import { ISSUE_TITLE, casesToRepeat, judgeAll, judgeRun, render, report } from '../lib/claude-dialogs-weekly.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DIR = path.join(ROOT, 'src/daemon/approvals/__tests__/fixtures/claude-dialogs/2.1.358');
const readers = { ...askPicker, ...terminalPrompt, claudeQuestionsForm };
// What the recorded runs answer: the script writes it into new ones itself.
const ANSWERS = {
  'single-digit': [{ keys: ['2'] }], 'single-other': [{ keys: [], other: 'extra large, please' }], 'korean-digit': [{ keys: ['1'] }], 'plain-digit': [{ keys: ['2'] }],
  'multi-other': [{ keys: ['1'], other: '배터리가 적을 때, 밤에는 빼고' }], 'wide-other': [{ keys: [], other: 'only what 급한 일 is about and never after six' }],
  'several-all': [{ keys: ['1'] }, { keys: ['1', '3'], other: '배터리가 적을 때, 밤에는 빼고' }, { keys: ['2'] }, { keys: ['2'] }],
  'two-all': [{ keys: ['2'] }, { keys: ['1'] }], 'header-all': [{ keys: ['1'] }, { keys: ['2'] }],
  'lead-ask-digit': [{ keys: ['2'] }],
};
const run = (name) => ({
  ...JSON.parse(fs.readFileSync(path.join(DIR, `claude-${name}.json`), 'utf8')),
  answers: ANSWERS[/^ask-(.*)-\d+x\d+$/.exec(name)?.[1]],
});
/** The run with every screen's rows changed. */
const redrawn = (name, change) => {
  const r = run(name);
  return { ...r, frames: r.frames.map((f) => ({ ...f, screen: f.screen.map(change) })) };
};

describe('judging a version', () => {
  // A 15-row pane scrolls its options, which never reads: the check draws at 40 rows.
  it.each(fs.readdirSync(DIR).filter((f) => !f.includes('44x15')))('reads the recorded %s', (file) => {
    expect(judgeRun(run(file.slice('claude-'.length, -'.json'.length)), readers)).toMatchObject({ state: 'read' });
  });

  it.each([
    ['a question with another key hint', redrawn('ask-single-digit-60x40', (r) => r.replace('esc to cancel', 'esc to leave')), 'the question as it is drawn'],
    ['an answer reported in other words', redrawn('ask-single-digit-60x40', (r) => r.replace("Answered Claude's questions:", 'Thanks:')), 'the report of the answer (key 1)'],
    ['Cancel reported in other words', redrawn('ask-single-cancel-60x40', (r) => r.replace('Declined to answer', 'Skipped')), 'the report after Cancel (key 1)'],
    ['a question that stays after the last key', { ...run('ask-plain-digit-60x40'), frames: [run('ask-plain-digit-60x40').frames[0], { key: '2', screen: run('ask-plain-digit-60x40').frames[0].screen }] }, 'the question is still up after the last key (key 1)'],
    ['a review with other headers', redrawn('ask-header-all-44x40', (r) => r.replace(/^ {2}Size: *$/, '  Size (2):')), 'the review after a key (key 2)'],
    ['a permission dialog with another key row', redrawn('bash-short-down-60x40', (r) => r.replace('tab to amend', 'a to amend')), 'not taken for an open dialog'],
    ['a command drawn another way', redrawn('bash-short-down-60x40', (r) => r.replace(' npm publish', ' $ npm publish')), 'does not match its own call'],
    ['a Yes in other words', redrawn('bash-short-down-60x40', (r) => r.replace('1. Yes', '1. Allow')), 'no plain Yes'],
    ['an agent\'s dialog with another part in its key row', redrawn('agent-short-down-60x40', (r) => r.replace('ctrl+x ctrl+k twice', 'ctrl+k')), 'not taken for an open dialog'],
    ['an agent\'s dialog that does not name it', redrawn('agent-short-down-60x40', (r) => r.replace(' · from the general-purpose agent', '')), 'does not say that an agent asks'],
    ['a countdown in other words', redrawn('bash-danger-down-60x40', (r) => r.replace('automatically block', 'automatically drop')), 'the countdown'],
    ['a plan with another key row', redrawn('plan-feedback-60x40', (r) => r.replace('esc to cancel', 'esc to leave')), 'the plan'],
    ['no dialog the script recognised', { case: 'read', cols: 60, calls: [], failed: 'dialog', called: true, answered: false, screen: ['something new'] }, 'no dialog was recognised'],
  ])('finds %s', (_what, drawn, why) => {
    const judged = judgeRun(drawn, readers);
    expect(judged).toMatchObject({ state: 'unknown', why });
    expect(judged.shape).not.toMatch(/Yes|publish|something/);
  });

  it('does not call a run that drew nothing an unknown dialog', () => {
    const failed = (stage, more = {}) => ({ case: 'single', run: 'digit', cols: 60, questions: [], failed: stage, called: true, answered: false, screen: ['❯ '], ...more });
    for (const [drawn, why] of [
      [failed('unfinished'), 'the check was cut short'],
      [failed('start'), 'Claude did not start'],
      [failed('key'), 'the screen did not settle'],
      [failed('dialog', { called: false }), 'Claude did not take the call'],
      [failed('dialog', { answered: true }), 'Claude did not ask'],
      [failed('dialog', { exited: true }), 'Claude ended'],
    ]) {
      expect(judgeRun(drawn, readers)).toMatchObject({ state: 'not-drawn', why });
      expect(judgeAll('2.1.400', [drawn, drawn], readers)).toMatchObject({ state: 'not-started', runs: [] });
    }
    expect(judgeAll('2.1.400', [], readers)).toMatchObject({ state: 'not-started' });
    expect(judgeAll('2.1.400', [run('read-show-60x40'), failed('start')], readers)).toMatchObject({ state: 'read' });
  });

  it('draws again what did not read, also when the first time was cut short', () => {
    const unfinished = (name) => ({ case: name, run: 'show', cols: 120, calls: [], failed: 'unfinished', screen: [] });
    const unknown = { ...redrawn('bash-short-down-60x40', (r) => r.replace('tab to amend', 'a to amend')) };
    const read = run('read-show-60x40');
    expect(casesToRepeat([read, unknown], readers)).toEqual(['bash-short']);
    expect(casesToRepeat([read, unknown, unfinished('read'), unfinished('bash-short')], readers)).toEqual(['bash-short']);
    expect(casesToRepeat([unknown, unknown], readers)).toEqual(['bash-short']);
    expect(casesToRepeat([read, { ...unfinished('plan'), failed: 'key' }], readers)).toEqual(['plan']);
    expect(casesToRepeat([read, unfinished('plan')], readers)).toEqual([]);
    expect(casesToRepeat([unfinished('read'), { ...unfinished('plan'), failed: 'start' }], readers)).toEqual([]);
  });

  it('notices a version that redraws every dialog', () => {
    const drawn = { case: 'single', run: 'digit', cols: 60, questions: [], failed: 'dialog', called: true, answered: false, screen: ['> 1) Small'] };
    expect(judgeAll('2.1.400', [drawn, drawn], readers)).toMatchObject({ state: 'unknown' });
  });
});

describe('the one issue', () => {
  const URL = 'https://github.com/o/r/actions/runs/1';
  const unknown = { version: '2.1.400', state: 'unknown', runs: [{ name: 'single digit, 60 columns', state: 'unknown', why: 'the question as it is drawn', shape: '0:─:60 2:a:13 _' }, { name: 'read show, 60 columns', state: 'read' }] };
  const read = { version: '2.1.401', state: 'read', runs: [{ name: 'read show, 60 columns', state: 'read' }] };
  const fakeGh = (open = []) => {
    const calls = [];
    const gh = (args) => {
      calls.push(args);
      if (args[1] === 'list') return { status: 0, stdout: JSON.stringify(open), stderr: '' };
      return { status: 0, stdout: args[1] === 'create' ? 'https://github.com/o/r/issues/9' : '', stderr: '' };
    };
    return { gh, calls, did: () => calls.filter((c) => c[0] === 'issue').map((c) => c[1]) };
  };
  const ours = { number: 7, title: ISSUE_TITLE, author: { is_bot: true } };
  const of = (t, result) => report(t.gh, { result, url: URL, repo: 'o/r' });

  it('is opened with the version and the dialog', () => {
    const t = fakeGh();
    expect(of(t, unknown)).toContain('/issues/9');
    const body = t.calls.at(-1)[t.calls.at(-1).indexOf('--body') + 1];
    expect(body).toContain('Claude Code 2.1.400 draws 1 of 2 dialogs');
    expect(body).toContain('**single digit, 60 columns**: the question as it is drawn');
    expect(body).toContain(URL);
  });

  it('is rewritten, never opened twice, and closed once everything reads again', () => {
    const again = fakeGh([ours]);
    expect(of(again, unknown)).toBe('updated #7');
    expect(again.did()).toEqual(['list', 'edit']);
    const closed = fakeGh([ours]);
    expect(of(closed, read)).toBe('closed #7');
    expect(closed.did()).toEqual(['list', 'close']);
  });

  it('is somebody else\'s when a person opened one with its title', () => {
    const t = fakeGh([{ ...ours, author: { is_bot: false } }]);
    of(t, read);
    expect(t.did()).toEqual(['list']);
  });

  it('is left alone when the version could not be checked, or not wholly', () => {
    const t = fakeGh([ours]);
    for (const version of ['2.1.400', '']) of(t, { version, state: 'not-started', reason: 'it does not start', runs: [] });
    expect(t.calls).toEqual([]);
    of(t, { ...read, runs: [...read.runs, { name: 'plan', state: 'not-drawn', why: 'Claude did not start' }] });
    expect(t.did()).toEqual(['list']);
  });

  it('says that a version could not be checked, and lets no markup through', () => {
    expect(render({ version: '2.1.400', state: 'not-started', reason: 'its package could not be fetched', runs: [] })).toBe(
      'Claude Code 2.1.400 could not be checked: its package could not be fetched. This says nothing about its dialogs.\n');
    expect(render({ ...unknown, runs: [{ ...unknown.runs[0], shape: '`@someone <b>' }] })).not.toMatch(/@someone|<b>/);
  });
});

it('runs the downloaded program without a token that can write', () => {
  const text = fs.readFileSync(path.join(ROOT, '.github/workflows/claude-dialogs-weekly.yml'), 'utf8').replace(/\r\n/g, '\n');
  const draw = text.slice(text.indexOf('\n  draw:'), text.indexOf('\n  issue:'));
  expect(draw).toContain('persist-credentials: false');
  expect(draw).not.toMatch(/GH_TOKEN|github\.token|secrets\.|: write/);
});
