// The AskUserQuestion dialog as Claude Code draws it from 2.1.339 on: an `Ask`
// header, rows set in by two columns, a blank row instead of the bottom rule.
// Every screen is the real TUI's (fixtures/claude-dialogs, drawn by
// scripts/claude-dialog-screens.mjs), the one before a key and the one after it.
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  answerListMatches,
  answersConfirmed,
  askAnswerSteps,
  askConfirmBaseline,
  askDeclinedOnScreen,
  askPickerOnScreen,
  askPickerUntouched,
  askPickerUntouchedRead,
  askScreenMeets,
  askScreenShape,
  parseAskPicker,
  type AskAnswer,
  type AskFormQuestion,
} from '../askPicker';
import { questionOnScreen } from '../approvalKeystrokes';
import { claudeQuestionsForm } from '../askUserQuestion';
import { UNKNOWN_CELL } from '../../sessionTextReplay';

const DIR = path.join(__dirname, 'fixtures', 'claude-dialogs');
interface Run { questions: unknown[]; frames: Array<{ key?: string; screen: string[] }> }
// Read with fs, not a JSON import: a JSON import breaks the daemon build.
const run = (name: string, version = '2.1.358') => {
  const data = JSON.parse(fs.readFileSync(path.join(DIR, version, `claude-ask-${name}.json`), 'utf8')) as Run;
  const questions = claudeQuestionsForm({ tool_input: { questions: data.questions } })!.questions! as AskFormQuestion[];
  return { questions, frames: data.frames, first: data.frames[0]!.screen };
};

const TYPED = '배터리가 적을 때, 밤에는 빼고';
const RUNS: Array<[string, AskAnswer[]]> = [
  ['single-digit-60x40', [{ keys: ['2'] }]],
  ['single-other-60x40', [{ keys: [], other: 'extra large, please' }]],
  ['korean-digit-60x40', [{ keys: ['1'] }]],
  ['plain-digit-60x40', [{ keys: ['2'] }]],
  ['multi-other-44x50', [{ keys: ['1'], other: TYPED }]],
  ['wide-other-60x40', [{ keys: [], other: 'only what 급한 일 is about and never after six' }]],
  ['several-all-44x50', [{ keys: ['1'] }, { keys: ['1', '3'], other: TYPED }, { keys: ['2'] }, { keys: ['2'] }]],
  ['two-all-118x43', [{ keys: ['2'] }, { keys: ['1'] }]],
  ['header-all-60x40', [{ keys: ['1'] }, { keys: ['2'] }]],
  ['header-all-44x40', [{ keys: ['1'] }, { keys: ['2'] }]],
];

describe('the dialog of Claude Code 2.1.339 and later', () => {
  it.each([
    ...RUNS.map(([name, answers]) => [name, '2.1.358', answers] as const),
    // The first version with this dialog writes its hint in capitals.
    ...RUNS.filter(([name]) => /^(single|multi|several)-/.test(name)).map(([name, answers]) => [name, '2.1.339', answers] as const),
  ])('%s (%s): reads the untouched question, then every key as the answer types it', (name, version, answers) => {
    const { questions, frames, first } = run(name, version);
    expect(askPickerUntouched(parseAskPicker(first), questions)).toBe(true);
    const steps = askAnswerSteps(questions, answers);
    frames.slice(1).forEach(({ key, screen }, i) => {
      expect(key).toBe(steps[i]!.key);
      const { expect: expected } = steps[i]!;
      if (expected.view === 'closed' || expected.view === 'review-or-closed') {
        expect(parseAskPicker(screen)).toBeNull();
        expect(askPickerOnScreen(screen)).toBe(false);
        expect(answersConfirmed(screen, askConfirmBaseline(frames[i]!.screen), questions, answers)).toBe(true);
      } else {
        expect(askPickerOnScreen(screen)).toBe(true);
        expect(askScreenMeets(parseAskPicker(screen), expected, questions, answers)).toBe(true);
      }
    });
    // One multi-select question closes on its Submit row: no review, so its last step is not typed.
    const closed = steps.findIndex((step) => step.expect.view === 'review-or-closed');
    expect(frames.length - 1).toBe(closed < 0 ? steps.length : closed + 1);
  });

  it('draws the row lengths a refused answer logged on a Mac at 60 columns', () => {
    expect(askScreenShape(run('korean-digit-60x40').first, 18)).toBe(
      '0:─:60 2:a:13 _ 2:│:35 2:│:40 2:│:37 2:❯:20 7:w:34 7:w:19 4:N.:27 7:w:41 7:w:16 4:N.:18 7:w:36 7:w:17 4:N.:26 _ 2:w:51',
    );
  });

  it('reads the picker of a named session, and not one whose options a short pane scrolled', () => {
    const named = run('named-show-60x40');
    expect(askPickerUntouched(parseAskPicker(named.first), named.questions)).toBe(true);
    const short = run('named-show-44x15');
    expect(short.first.some((row) => /^ {2}\+\d more option/.test(row))).toBe(true);
    expect(parseAskPicker(short.first)).toBeNull();
    expect(askPickerOnScreen(short.first)).toBe(true);
  });

  it('proves the question for a one-key press and for Cancel', () => {
    const { questions, frames, first } = run('single-cancel-60x40');
    const record = { question: questions[0]!.text, choices: questions[0]!.options };
    expect(questionOnScreen(first, record)).toBe('match');
    expect(questionOnScreen(frames[1]!.screen, record)).toBe('absent');
    expect(askDeclinedOnScreen(frames[1]!.screen)).toBe(true);
    expect(askPickerOnScreen(frames[1]!.screen)).toBe(false);
  });

  describe('is refused unless it is this very question', () => {
    const { questions, first } = run('single-digit-60x40');
    const at = (text: string): number => first.findIndex((row) => row.includes(text));
    const edit = (text: string, to: string): string[] => first.map((row, i) => (i === at(text) ? to : row));
    const swap = (a: string, b: string): string[] => first.map((row, i) => (i === at(a) ? first[at(b)]! : i === at(b) ? first[at(a)]! : row));
    const insert = (after: string, row: string): string[] => [...first.slice(1, at(after) + 1), row, ...first.slice(at(after) + 1)];
    it.each([
      ['another question', edit('Which size?', '  Which sizes?')],
      ['another header', edit('Ask · Size', '  Ask · Sizes')],
      ['another option', edit('2. Medium', '    2. Maximum')],
      ['another description', edit('Medium size', '       Medium')],
      ['descriptions of other options', swap('Small size', 'Large size')],
      ['a label cut short', edit('2. Medium', '    2. Med…')],
      ['an option more', insert('Large size', '    4. Huge')],
      ['an option less', first.filter((_, i) => i !== at('3. Large') && i !== at('Large size'))],
      ['no free-text row', edit('Type something else', '    4. Something else')],
      ['a row not set in', edit('Medium size', 'Medium size')],
      ['a cursor that moved', edit('❯ 1. Small', '    1. Small').map((row) => row.replace(/^ {4}2\./, '  ❯ 2.'))],
      ['a scrolled list', edit('3. Large', '  ↓ 3. Large')],
      ['no rule above', first.map((row) => (/^─+$/.test(row) ? '' : row))],
      ['no blank row before the hint', first.filter((row, i) => i !== at('esc to cancel') - 1)],
      ['another hint', edit('esc to cancel', '  ↑/↓ to navigate · tab to amend · esc to cancel')],
      ['an input prompt under it', [...first.slice(2), '', '❯ ']],
      ['a menu under it', [...first.slice(3), '  ❯ 1. Yes', '    2. No', '  enter to confirm · esc to cancel']],
    ])('%s', (_what, rows) => {
      expect(rows).not.toEqual(first);
      expect(askPickerUntouched(parseAskPicker(rows), questions)).toBe(false);
    });

    it('a question wrapped behind a bar that not every row has', () => {
      const wrapped = run('korean-digit-60x40');
      const bar = wrapped.first.findIndex((row) => row.startsWith('  │ '));
      const rows = wrapped.first.map((row, i) => (i === bar ? row.replace('│ ', '') : row));
      expect(askPickerUntouched(parseAskPicker(rows), wrapped.questions)).toBe(false);
    });

    it('a tab bar that lists other tabs, or answered ones', () => {
      const two = run('two-all-118x43');
      for (const [from, to] of [['License', 'Licence'], ['Size   ', 'Size ✔   '], ['   License', ''], ['   Submit', '']] as const) {
        const rows = two.first.map((row) => (row.startsWith('  Ask  ') ? row.replace(from, to) : row));
        expect(rows).not.toEqual(two.first);
        expect(askPickerUntouched(parseAskPicker(rows), two.questions)).toBe(false);
      }
    });

    it('a review that lists another answer, header or order', () => {
      const two = run('two-all-118x43');
      const review = two.frames[2]!.screen;
      const answers: AskAnswer[] = [{ keys: ['2'] }, { keys: ['1'] }];
      const meets = (rows: string[]): boolean => askScreenMeets(parseAskPicker(rows), { view: 'review' }, two.questions, answers);
      expect(meets(review)).toBe(true);
      const size = review.findIndex((row) => row.startsWith('  Size: '));
      expect(meets(review.map((row) => row.replace('Medium', 'Large')))).toBe(false);
      expect(meets(review.map((row) => row.replace('  Size:    ', '  Sizes:   ')))).toBe(false);
      expect(meets(review.map((row, i) => (i === size ? review[size + 1]! : i === size + 1 ? review[size]! : row)))).toBe(false);
      expect(meets(review.filter((_, i) => i !== size))).toBe(false);
      expect(meets(review.map((row) => row.replace('1. Submit answers', '1. Submit')))).toBe(false);
    });
  });

  it('reads a review whose first answer ends in a colon', () => {
    const { questions, frames } = run('header-all-60x40');
    const review = frames[2]!.screen.map((row) => row.replace(/: {2,}MIT/, ':  only these:'));
    expect(review).not.toEqual(frames[2]!.screen);
    expect(askScreenMeets(parseAskPicker(review), { view: 'review' }, questions, [{ keys: [], other: 'only these:' }, { keys: ['2'] }])).toBe(true);
  });

  it('takes a cut header only for the header it starts, and only when the review has room for it', () => {
    const { questions, first, frames } = run('header-all-44x40');
    const untouched = (header: string, rows = first): boolean =>
      askPickerUntouched(parseAskPicker(rows), [{ ...questions[0]!, header }, questions[1]!]);
    expect(untouched(questions[0]!.header!)).toBe(true);
    expect(untouched('A rather long header for another tab')).toBe(true); // drawn the same: the question's own text tells
    expect(untouched('A rather long heading for one tab')).toBe(false);
    expect(untouched('A rather long header for one tab that the review would wrap')).toBe(false);
    expect(untouched(questions[0]!.header!, first.map((row) => row.replace('A rather long header fo…', 'A rather…')))).toBe(false);

    const review = frames[2]!.screen;
    const answers: AskAnswer[] = [{ keys: ['1'] }, { keys: ['2'] }];
    const meets = (rows: string[], of = questions): boolean => askScreenMeets(parseAskPicker(rows), { view: 'review' }, of, answers);
    expect(meets(review)).toBe(true);
    expect(meets(review, [{ ...questions[0]!, header: 'A rather long header for another tab' }, questions[1]!])).toBe(false);
    expect(meets(review.map((row) => row.replace('  Medium', '  Large')))).toBe(false);
    const at = review.findIndex((row) => row.trimEnd() === '  Size:');
    expect(meets(review.filter((_, i) => i !== at))).toBe(false);
    expect(meets([...review.slice(1, at), '  MIT', ...review.slice(at)])).toBe(false);
  });

  it('takes a cell the read could not see for nothing but itself, and never in the chosen label', () => {
    const { questions, first } = run('single-digit-60x40');
    const blank = (text: string) => {
      const hide = (fill: string): string[] => first.map((row) => (row.endsWith(text) ? `${row.slice(0, -1)}${fill}` : row));
      return [hide(' '), hide(UNKNOWN_CELL)] as const;
    };
    const read = (text: string, key: string) => {
      const [rows, unknown] = blank(text);
      return askPickerUntouchedRead(parseAskPicker(rows), questions, unknown, [{ keys: [key] }]);
    };
    expect(read('Ask · Size', '2')).toBe('meets');
    expect(read('2. Medium', '1')).toBe('meets');
    expect(read('2. Medium', '2')).toBe('unknown');
  });
});

describe('an answer Claude quotes in a list', () => {
  it('matches in quotes only when it holds a comma or a quote', () => {
    expect(answerListMatches('Cheese, "plums, \\"ripe\\""', ['Cheese', 'plums, "ripe"'])).toBe(true);
    expect(answerListMatches('"plums, ripe"', ['plums, ripe'])).toBe(true);
    expect(answerListMatches('plums, ripe', ['plums, ripe'])).toBe(true);
    expect(answerListMatches('"Cheese"', ['Cheese'])).toBe(false);
    expect(answerListMatches('"plums", "ripe"', ['plums, ripe'])).toBe(false);
  });
});
