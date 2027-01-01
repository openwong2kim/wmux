// Claude Code's AskUserQuestion picker, read off the pane's visible grid, and
// the keys that answer it from a `decision-v2` `questions` form (#1649).
//
// Pure: the registry reads the screen and writes the keys (see
// ApprovalRegistry.driveQuestions); this module only says what is on screen,
// which keys an answer takes, and what the screen must show after each one.
//
// Everything here follows the screens measured on Claude Code 2.1.283
// (fixtures/terminal-prompts/claude-ask-*.json, KEYS.md):
//
//    ────────────────────────────────────────────
//    ←  ☒ Size  ☐ Toppings  ✔ Submit  →          tab bar (one tab per question)
//
//    Which toppings?
//
//    ❯ 1. [✔] Cheese                             multi-select rows carry a box
//             Add cheese
//      2. [ ] Olives
//             Add olives
//      3. [ ] Basil
//             Add basil
//      4. [ ] Type something                      the free-text ("Other") row
//         Submit                                  multi-select only
//    ────────────────────────────────────────────
//      5. Chat about this
//
//    Enter to select · Tab/Arrow keys to navigate · Esc to cancel
//
// and, once every question is answered, the review screen ("Review your
// answers", `● question` / `→ answer` pairs, `1. Submit answers`,
// `2. Cancel`). A single single-select question draws a one-tab bar
// (` ☐ Color`) with no Submit tab; its digit submits at once. A single
// multi-select question draws the Submit tab too on Claude Code 2.1.288
// (`←  ☐ Fruit  ✔ Submit  →`), and Enter on its Submit row draws the review.
//
// Claude Code 2.1.292 draws a question that wraps with a `│ ` gutter on each
// of its rows (`│ How should we scope …` / `│ every daemon feature …`); a
// one-row question, the option rows and their descriptions draw none. The
// review screen draws the same gutter before a wrapped `● question` entry.
//
// A pane too short for the whole picker (measured on 2.1.296, 44 columns: 16
// rows or fewer, which a phone sets when it sizes the pane to its own view)
// shows its bottom: first the top rule scrolls off (the tab bar is row 0),
// then the tab bar (the question is the first text), then Claude scrolls the
// option list itself (`↓ 2.` marks rows below, the free-text row is not
// drawn). The first two still read as the picker; a scrolled list never does.
//
// A single-select question whose options carry a `preview` is drawn side by
// side on Claude Code 2.1.311 (measured at 40 and 57 columns, KEYS.md): the
// option labels alone on the left (a long label wraps onto a 4-space indent;
// no description, no free-text row), a box holding the focused option's
// preview on the right, its top `┌───┐` on option 1's row, and `Notes: press
// n to add notes` under it. The chat row under the bottom rule has no digit.
// Only the left column is read: every row from option 1 to the bottom rule is
// cut at the box's column, so nothing of the preview reaches a label. There a
// digit only moves the cursor; Enter selects.
//
// Claude Code 2.1.339 redrew the dialog (measured on 2.1.358, KEYS.md). Every
// row is set in by two columns, the header carries no box, nothing stands
// between the question and its options, and a blank row, not a rule and a chat
// row, ends them. The hint shows what fits the pane and the row under the cursor:
//
//    ────────────────────────────────────────────
//      Ask · Size                                 one question
//      Ask  Size ✔   Toppings   Submit            several (wraps on a narrow pane)
//
//      Which size?
//      ❯ 1. Small
//           Small size
//        2. Type something else                   the free-text row
//
//      ↑/↓ to navigate · enter to select · esc to cancel
//
// Its review lists each question's HEADER with the answer (`  Size:  Small`),
// then `1. Submit answers` / `2. Cancel`; one multi-select question draws no
// Submit tab and no review. A short pane keeps the header and the question and
// scrolls the options (`↓ 3.`, `+1 more option`), which never reads as the
// picker. Option previews are gone. The keys are the same.
//
// Measured key effects (KEYS.md): on a single-select question a digit selects
// and moves to the next tab (or, alone, submits); on a multi-select question a
// digit only toggles its row and the cursor stays put; the free-text row of a
// multi-select takes typing only with the cursor on it (`↓`); `↓` past it lands
// on the in-question Submit row, where Enter moves on; on the review screen `1`
// submits. Anything this module cannot read as exactly what a key should have
// drawn is a mismatch, and the driver stops rather than guess.

import type { DecisionForm } from './types';
import { UNKNOWN_CELL } from '../sessionTextReplay';
import { showsScreenReaderKeyRow } from './screenReaderKeyRow';
import { terminalCharWidth } from '../../shared/terminalUnicode';

export type AskFormQuestion = NonNullable<DecisionForm['questions']>[number];

/** One numbered row of the picker (an option, the free-text row, or a review row). */
export interface AskPickerRow {
  /** The digit drawn before the row ('1', '2', …). */
  key: string;
  /** The row's text, whitespace runs collapsed, without its checkbox. */
  label: string;
  /** Multi-select rows only: the box is ticked. */
  checked?: boolean;
  /** The `❯` cursor is on this row. */
  cursor: boolean;
  /** Question view: the rows under it up to the next one (its wrapped label, then its description), trimmed. */
  more?: string[];
}

interface AskPickerTabs {
  /** One per question, in order; `answered` is a `☒` (else `☐`). */
  tabs: Array<{ label: string; answered: boolean }>;
  /** The trailing `✔ Submit` tab (drawn for several questions, or one multi-select). */
  submitTab: boolean;
  /** Drawn by Claude Code 2.1.339 or later (an `Ask` header, rows set in by two columns). */
  askHeader?: true;
  /** With `askHeader`, when a tab's label is cut (`A rather long header fo…`): the dialog's width in columns. */
  cutIn?: number;
  /**
   * The tab bar scrolled off the top of a short pane: `tabs` is empty and
   * nothing is known of the header or which tabs are answered (see tabsMatch).
   */
  topCut?: true;
}

export interface AskPickerQuestionView extends AskPickerTabs {
  view: 'question';
  /** The question text, wrapped rows joined with one space. */
  question: string;
  /** Every numbered row above the bottom rule; the free-text row is the last. */
  options: AskPickerRow[];
  /** Whether the rows carry checkboxes. */
  multiSelect: boolean;
  /**
   * Multi-select: the in-question Submit row under the free-text row. Claude
   * Code 2.1.288 labels it `Next` on a question that is not the last one.
   */
  submitRow?: { cursor: boolean; next: boolean };
  /**
   * The side-by-side preview layout: `options` are the labels of the left
   * column only (no free-text row), each `more` its wrapped label rows.
   */
  preview?: true;
}

export interface AskPickerReviewView extends AskPickerTabs {
  view: 'review';
  /**
   * `● question` / `→ answer` pairs, wrapped rows joined with one space. With
   * `askHeader`, `question` is the question's header: the screen shows no more.
   */
  entries: Array<{ question: string; answer: string }>;
  /**
   * 2.1.339 in a narrow pane: a header on rows of its own, its answer under it,
   * with nothing between two questions. Only the form can tell them apart
   * (stackedEntries), so the rows are kept and `entries` is empty.
   */
  stacked?: string[];
  /** `1. Submit answers`, `2. Cancel`. */
  rows: AskPickerRow[];
}

export type AskPickerScreen = AskPickerQuestionView | AskPickerReviewView;

/** What the screen must show once a key has drawn. */
export type AskExpectation =
  /** Question `q` on screen: the cursor on option `cursor` (or the Submit row), exactly `checked` ticked, the free-text row showing `other` (null: its placeholder). */
  | { view: 'question'; q: number; cursor: string | 'submit'; checked: readonly string[]; other: string | null }
  /** The review screen, listing every question with the answer given. */
  | { view: 'review' }
  /** The picker is gone and Claude's transcript shows the answers (the last key). */
  | { view: 'closed' }
  /** A single multi-select question: its review screen, or — unmeasured — the picker already closed. */
  | { view: 'review-or-closed' };

export interface AskStep {
  /** The bytes of one key (a bracketed paste counts as one). */
  key: string;
  expect: AskExpectation;
}

/** One question's answer: the chosen option keys, and the free text typed into its "Other" row. */
export interface AskAnswer {
  keys: readonly string[];
  other?: string;
}

const RULE = /^─{10,}$/;
const OPTION_ROW = /^(❯ | {2})(\d{1,2})\. (.*)$/;
const CHECKBOX = /^\[( |✔)\] ?(.*)$/;
const QUESTION_GUTTER = /^│ ?/;
const REVIEW_GUTTER = /^│\s*/;
const SUBMIT_ROW = /^(❯| ) {4}(Submit|Next)$/;
const FREE_TEXT_PLACEHOLDER = /^Type something(?:\.| else)?$/;
/** How far 2.1.339 sets every row of the dialog in. */
const ASK_INDENT = '  ';
const ASK_ONE_HEADER = /^ {2}Ask · (\S.*)$/;
const ASK_TABS_HEADER = /^ {2}Ask {2}(\S.*)$/;
/** A further row of a tab bar that a narrow pane wraps (between two tabs). */
const ASK_TABS_MORE = /^ {3}(\S.*)$/;
/** Claude cuts a tab's label to 24 columns, the `…` included; a wide character may leave two unused. */
const ASK_TAB_CUT_MIN = 22;
/** `Size:       Medium`: a question's header and its answer on the review. */
const ASK_REVIEW_ENTRY = /^(\S.*?): {2,}(\S.*)$/;
/** The key hint of that dialog, whole: only key names a pane was seen to draw (2.1.339 in capitals, `Enter to select`). */
const ASK_HINT = /^(?:(?:↑\/↓ to navigate|←\/→ to switch|enter to (?:select|submit|confirm)|space to toggle|ctrl\+g to edit in [^·❯]+) · )*esc to cancel$/i;
/** Its end, where the words alone say that a question is up (a permission dialog ends otherwise). */
const ASK_HINT_END = /(?:^|· )(?:enter to (?:select|submit)|space to toggle) · esc to cancel$/i;
/**
 * The header of Claude's answered report, after its reply marker: `User
 * answered Claude's questions:` (2.1.296) and `Answered Claude's questions:`
 * (read from the 2.1.333 binary).
 */
const ANSWERED_HEADER = /^(?:User a|A)nswered Claude's questions:$/;
const ANSWERED_ENTRY = /^(?:⎿\s+)?·\s+(.*)$/;
const CHAT_ROW_LABEL = 'Chat about this';
/** The preview box's top edge, from its `┌` (drawn on option 1's row). */
const PREVIEW_TOP = /^┌─+┐$/;
/** The preview layout draws its chat row with no digit. */
const PREVIEW_CHAT_ROW = /^ {2}Chat about this$/;
/** The key hint under a question view (its rows joined with one space). */
const HINT = /^Enter to select · .+ · Esc to cancel$/;
/**
 * The hint of a picker for ONE question: Claude draws `↑/↓ to navigate` then,
 * and `Tab/Arrow keys to navigate` for several (measured in the 2.1.296 binary).
 */
const ONE_QUESTION_HINT = /· ↑\/↓ to navigate ·/;
/** A preview picker for several questions keeps `↑/↓ to navigate` and adds this. */
const SEVERAL_QUESTIONS_HINT = /· Tab to switch questions ·/;
/** Rows the hint may take once a narrow pane wraps it. */
const HINT_MAX_ROWS = 4;
/** The review screen's own rows: a picker is up even with no hint drawn. */
const REVIEW_ROWS: ReadonlySet<string> = new Set(['Review your answers', 'Ready to submit your answers?']);
/**
 * The header of Claude's declined report, after its reply marker and
 * whitespace normalized: `User declined to answer questions` (2.1.296),
 * `Declined to answer Claude's questions:` (2.1.332, #3564). Up to three
 * words may sit between "answer" and "questions" so the next rewording
 * still retires the record; the row must start with the phrase.
 */
const DECLINED_HEADER = /^(?:user )?declined to answer(?: \S+){0,3} questions:?$/i;
/** A rule row carrying the session's name (`/rename`): `────… <name> ─`. */
const LABELED_RULE = /^─+ \S(?:.*\S)? ─$/;

export const ASK_KEY_DOWN = '\x1b[B';
export const ASK_KEY_ENTER = '\r';
/** The review screen's "Submit answers" row (measured: `1`). */
export const ASK_KEY_REVIEW_SUBMIT = '1';
/** The other-text width allowed when the pane's width is unknown (fits one row of an 80-column pane). */
export const ASK_OTHER_FALLBACK_WIDTH = 66;
/** Bound on the answer-list matcher's work: labels are agent-authored. */
const LIST_MATCH_BUDGET = 10_000;

const normalize = (text: string): string => text.replace(/\s+/g, ' ').trim();
const compact = (text: string): string => text.replace(/\s+/g, '');

/**
 * The widest free text the "Other" row can show on one row of a `cols`-wide
 * pane (a wide character counts two), so the driver can read it back whole
 * before it moves on: the grid less the row's `  ❯ N. [✔] ` prefix (2.1.339) and a margin
 * for the cursor. Any wider and that dialog wraps it (measured: 47 columns of 60).
 */
export function askOtherMaxWidth(cols: number | undefined): number {
  if (!cols) return ASK_OTHER_FALLBACK_WIDTH;
  return Math.min(2000, Math.max(0, cols - 14));
}

/**
 * Free text whose echo could not be told apart from the empty row: the echo
 * check compares texts with every space removed, so `Type some thing` reads
 * as the placeholder too.
 */
export function isFreeTextPlaceholder(text: string): boolean {
  return /^Typesomething(?:\.|else)?$/.test(compact(text));
}

/**
 * Free text that, typed into the "Other" row, starts the row like a checkbox
 * (`[ ] `, `[✔] `): the row would no longer read as the free-text row.
 */
export function readsAsCheckbox(text: string): boolean {
  return /^\s*\[( |✔)\]/.test(text);
}

/**
 * The same question text: compared with every space removed, because Claude
 * wraps a text with no spaces (CJK, a long path) inside a word, and the review
 * and answered-block rows are narrower than the picker's. The whole text, never
 * a prefix: two questions may start alike.
 */
export function sameQuestionText(screen: string, form: string): boolean {
  const text = compact(screen);
  return text.length > 0 && text === compact(form);
}

/** Columns `text` takes on the grid, a wide character counting two. */
function columnsOf(text: string): number {
  let width = 0;
  for (const ch of text) width += terminalCharWidth(ch.codePointAt(0) ?? 0);
  return width;
}

/**
 * The column of the preview box on an option row (`❯ 1. Label   ┌────┐`), or
 * null when the row draws none: a `┌───┐` that ends the row, with a blank
 * between it and the label.
 */
function previewColumn(row: string): number | null {
  const at = row.lastIndexOf('┌');
  if (at <= 0 || row[at - 1] !== ' ' || !PREVIEW_TOP.test(row.slice(at))) return null;
  return columnsOf(row.slice(0, at));
}

/**
 * The row's text left of column `col`, right-trimmed, or null when the row
 * does not split there: a wide character across the column, or text on both
 * sides of it with no blank between (not two columns at all). An unknown cell
 * (a read with unknown cells) may be the blank.
 */
function leftOfColumn(row: string, col: number): string | null {
  let width = 0;
  let at = 0;
  for (const ch of row) {
    if (width >= col) break;
    width += terminalCharWidth(ch.codePointAt(0) ?? 0);
    at += ch.length;
  }
  if (width > col) return null;
  const left = row.slice(0, at);
  const blank = (ch: string | undefined): boolean => ch === ' ' || ch === UNKNOWN_CELL;
  if (at < row.length && !blank(row[at]) && left.length > 0 && !blank(left[left.length - 1])) return null;
  return left.replace(/\s+$/, '');
}

/**
 * Where a question view was read on the grid, for a read with unknown cells
 * (see drawnMatches): the label's row and column of each option and the rows
 * of its `more` (and, in the preview layout, the column those rows are cut
 * at), the question's rows, the tab bar's row. Kept beside the views, not in
 * them.
 */
const optionAt = new WeakMap<AskPickerRow, { row: number; col: number; more: number[]; cut?: number }>();
const questionAt = new WeakMap<AskPickerQuestionView, { rows: number[]; gutter: boolean }>();
const barAt = new WeakMap<AskPickerQuestionView, number>();

function parseTabBar(row: string): AskPickerTabs | null {
  let text = row.trim();
  if (text.startsWith('←')) text = text.slice(1).trim();
  if (text.endsWith('→')) text = text.slice(0, -1).trim();
  if (!/^[☐☒✔] /.test(text)) return null;
  // [mark, label, mark, label, …]
  const parts = text.split(/([☐☒✔])/).slice(1);
  const tabs: AskPickerTabs['tabs'] = [];
  let submitTab = false;
  for (let k = 0; k < parts.length; k += 2) {
    const mark = parts[k]!;
    const label = normalize(parts[k + 1] ?? '');
    if (!label || submitTab) return null;
    if (mark === '✔') {
      if (label !== 'Submit') return null;
      submitTab = true;
    } else {
      tabs.push({ label, answered: mark === '☒' });
    }
  }
  return tabs.length > 0 ? { tabs, submitTab } : null;
}

/**
 * The `Ask` header of Claude Code 2.1.339 at row `at`, and the row after it (a
 * blank one), or null. Tabs stand three spaces apart, an answered one ends in `✔`.
 */
function parseAskHeader(rows: readonly string[], at: number): { tabs: AskPickerTabs; end: number } | null {
  const one = ASK_ONE_HEADER.exec(rows[at]!);
  if (one) {
    if (rows[at + 1]?.trim() !== '') return null;
    return { tabs: { tabs: [{ label: normalize(one[1]!), answered: false }], submitTab: false, askHeader: true }, end: at + 1 };
  }
  const first = ASK_TABS_HEADER.exec(rows[at]!);
  if (!first) return null;
  const parts = first[1]!.split('   ');
  let end = at + 1;
  for (; end < rows.length && rows[end]!.trim(); end++) {
    const more = ASK_TABS_MORE.exec(rows[end]!);
    if (!more) return null;
    parts.push(...more[1]!.split('   '));
  }
  if (end >= rows.length || parts.pop()?.trim() !== 'Submit' || parts.length === 0) return null;
  const tabs = parts.map((part) => ({ label: normalize(part.replace(/ ✔$/, '')), answered: part.endsWith(' ✔') }));
  return tabs.every((tab) => tab.label) ? { tabs: { tabs, submitTab: true, askHeader: true }, end } : null;
}

/** `rows` from `start` on without the indent of 2.1.339's dialog (the same row numbers), or null when one lacks it. */
function withoutAskIndent(rows: readonly string[], start: number): readonly string[] | null {
  if (rows.some((row, i) => i >= start && row && !row.startsWith(ASK_INDENT))) return null;
  return rows.map((row, i) => (i >= start ? row.slice(ASK_INDENT.length) : row));
}

/** The key hint of 2.1.339's dialog from row `from` on, when nothing else is there, or null. */
function askHintBelow(rows: readonly string[], from: number): string | null {
  const text = normalize(rows.slice(from).join(' '));
  return ASK_HINT.test(text) ? text : null;
}

/** `seen.hint` receives the key hint under the view, its rows joined. */
function parseQuestionView(
  grid: readonly string[],
  start: number,
  bar: AskPickerTabs,
  seen: { hint?: string } = {},
): AskPickerQuestionView | null {
  const ask = bar.askHeader === true;
  const rows = ask ? withoutAskIndent(grid, start) : grid;
  if (!rows) return null;
  const text: string[] = [];
  const textAt: number[] = [];
  let i = start;
  for (; i < rows.length && !OPTION_ROW.test(rows[i]!); i++) {
    if (RULE.test(rows[i]!.trim())) return null;
    if (rows[i]!.trim()) {
      text.push(rows[i]!.trim());
      textAt.push(i);
    }
  }
  if (text.length === 0) return null;
  // A question that wraps draws a `│ ` gutter on every one of its rows (2.1.292);
  // a one-row question draws none. Stripped only from several rows that all
  // carry it: on one row a `│` is the question's own text.
  const gutter = text.length > 1 && text.every((row) => QUESTION_GUTTER.test(row));
  const question = gutter ? text.map((row) => row.replace(QUESTION_GUTTER, '')).filter((row) => row.trim()) : text;
  if (question.length === 0) return null;
  // The preview layout: from option 1's row to the bottom rule, only what is
  // left of the box's column is the picker's.
  const cut = i < rows.length && !ask ? previewColumn(rows[i]!) : null;
  const options: AskPickerRow[] = [];
  let multiSelect: boolean | undefined;
  let submitRow: { cursor: boolean; next: boolean } | undefined;
  let lastOption = -1;
  for (; i < rows.length; i++) {
    if (ask ? !rows[i]!.trim() : RULE.test(rows[i]!.trim())) break;
    const row = cut === null ? rows[i]! : leftOfColumn(rows[i]!, cut);
    if (row === null) return null;
    const m = OPTION_ROW.exec(row);
    if (m) {
      if (submitRow) return null;
      const box = CHECKBOX.exec(m[3]!);
      if (box && cut !== null) return null;
      if (multiSelect === undefined) multiSelect = !!box;
      else if (multiSelect !== !!box) return null;
      options.push({
        key: m[2]!,
        label: normalize(box ? box[2]! : m[3]!),
        cursor: m[1] === '❯ ',
        ...(box ? { checked: box[1] === '✔' } : {}),
      });
      optionAt.set(options[options.length - 1]!, {
        row: i,
        col: row.length - (box ? box[2]! : m[3]!).length + (ask ? ASK_INDENT.length : 0),
        more: [],
        ...(cut !== null ? { cut } : {}),
      });
      lastOption = i;
      continue;
    }
    // The Submit row sits right under the free-text row, and only on a
    // multi-select (a single-select description row may read "Submit" too).
    const s = SUBMIT_ROW.exec(row);
    if (s && multiSelect && !submitRow && lastOption === i - 1) {
      submitRow = { cursor: s[1] === '❯', next: s[2] === 'Next' };
      continue;
    }
    // Anything else continues the option above it: its wrapped label, then
    // its description.
    if (row.trim()) {
      if (submitRow || options.length === 0) return null;
      const option = options[options.length - 1]!;
      (option.more ??= []).push(row.trim());
      optionAt.get(option)!.more.push(i);
    }
  }
  // No bottom rule (2.1.339: no blank row): not a whole picker.
  if (i >= rows.length || options.length === 0) return null;
  const hint = ask ? askHintBelow(rows, i + 1) : hintBelow(rows, i + 1, cut === null ? String(options.length + 1) : null);
  if (hint === null) return null;
  seen.hint = hint;
  if (options.filter((o) => o.cursor).length + (submitRow?.cursor ? 1 : 0) > 1) return null;
  const view: AskPickerQuestionView = {
    view: 'question',
    ...bar,
    question: normalize(question.join(' ')),
    options,
    multiSelect: multiSelect === true,
    ...(submitRow ? { submitRow } : {}),
    ...(cut !== null ? { preview: true as const } : {}),
  };
  questionAt.set(view, { rows: textAt, gutter });
  return view;
}

/**
 * Under a question view's bottom rule Claude draws its `N. Chat about this`
 * row and the key hint, nothing else. Any other row (another menu, an input
 * prompt) means this is not the question that is up. The hint, or null.
 * `chatKey` null: the preview layout's chat row, which has no digit.
 */
function hintBelow(rows: readonly string[], from: number, chatKey: string | null): string | null {
  const hint: string[] = [];
  let chat = false;
  for (let i = from; i < rows.length; i++) {
    const text = rows[i]!.trim();
    if (!text) continue;
    const m = OPTION_ROW.exec(rows[i]!);
    const isChat = chatKey === null
      ? PREVIEW_CHAT_ROW.test(rows[i]!)
      : !!m && m[2] === chatKey && normalize(m[3]!) === CHAT_ROW_LABEL;
    if (isChat && !chat && hint.length === 0) {
      chat = true;
      continue;
    }
    hint.push(text);
  }
  const text = normalize(hint.join(' '));
  return HINT.test(text) ? text : null;
}

function parseReviewView(rows: readonly string[], start: number, bar: AskPickerTabs): AskPickerReviewView | null {
  const entries: Array<{ question: string[]; answer: string[] }> = [];
  let mode: 'question' | 'answer' | null = null;
  let i = start;
  for (; i < rows.length; i++) {
    // 2.1.292 draws a wrapped entry's `● question` rows behind a `│ ` gutter.
    const text = rows[i]!.trim().replace(REVIEW_GUTTER, '');
    if (text === 'Ready to submit your answers?') break;
    if (!text) {
      mode = null;
      continue;
    }
    const current = entries[entries.length - 1];
    if (text.startsWith('● ')) {
      entries.push({ question: [text.slice(2)], answer: [] });
      mode = 'question';
    } else if (text.startsWith('→ ')) {
      if (!current || current.answer.length > 0) return null;
      current.answer.push(text.slice(2));
      mode = 'answer';
    } else if (current && mode) {
      current[mode].push(text);
    } else {
      return null;
    }
  }
  if (i >= rows.length || entries.length === 0 || entries.some((e) => e.answer.length === 0)) return null;
  const choiceRows: AskPickerRow[] = [];
  for (i++; i < rows.length; i++) {
    const row = rows[i]!;
    if (!row.trim()) continue;
    const m = OPTION_ROW.exec(row);
    if (!m) return null;
    choiceRows.push({ key: m[2]!, label: normalize(m[3]!), cursor: m[1] === '❯ ' });
  }
  if (choiceRows.length === 0) return null;
  return {
    view: 'review',
    ...bar,
    entries: entries.map((e) => ({ question: normalize(e.question.join(' ')), answer: normalize(e.answer.join(' ')) })),
    rows: choiceRows,
  };
}

/**
 * The review of 2.1.339's dialog from row `start` on, or null: each question's
 * header and answer, every answer (and the rows it wraps onto) from one column,
 * then exactly `1. Submit answers` / `2. Cancel` and the key hint. A question
 * view always has its free-text row, so it never reads as one.
 */
function parseAskReview(grid: readonly string[], start: number, bar: AskPickerTabs): AskPickerReviewView | null {
  const rows = withoutAskIndent(grid, start);
  if (!rows) return null;
  const entries: AskPickerReviewView['entries'] = [];
  let column: number | undefined;
  let i = start;
  const block = rows.slice(start, rows.findIndex((row, k) => k > start && !row.trim()));
  const stacked = block[0]?.endsWith(':') && !ASK_REVIEW_ENTRY.test(block[0]) && block.every((row) => !/^\s/.test(row)) ? block : undefined;
  if (stacked) i += stacked.length;
  for (; i < rows.length && rows[i]!.trim(); i++) {
    const row = rows[i]!;
    const entry = ASK_REVIEW_ENTRY.exec(row);
    const answer = entry ? entry[2]! : row.trimStart();
    const at = columnsOf(row.slice(0, row.length - answer.length));
    if (at !== (column ??= at)) return null;
    if (entry) entries.push({ question: normalize(entry[1]!), answer: normalize(answer) });
    else if (entries.length > 0) entries[entries.length - 1]!.answer += ` ${normalize(answer)}`;
    else return null;
  }
  const choices: AskPickerRow[] = [];
  for (i++; i < rows.length && rows[i]!.trim(); i++) {
    const m = OPTION_ROW.exec(rows[i]!);
    if (!m) return null;
    choices.push({ key: m[2]!, label: normalize(m[3]!), cursor: m[1] === '❯ ' });
  }
  if ((entries.length === 0 && !stacked) || choices.map((row) => `${row.key}. ${row.label}`).join() !== '1. Submit answers,2. Cancel') return null;
  return askHintBelow(rows, i) === null ? null : { view: 'review', ...bar, entries, ...(stacked ? { stacked } : {}), rows: choices };
}

/** The rows of a `stacked` review as one entry per question of the form, or [] when its headers are not there in order. */
function stackedEntries(rows: readonly string[], questions: readonly AskFormQuestion[]): AskPickerReviewView['entries'] {
  const heads: number[] = [];
  for (const q of questions) {
    const from = heads.length === 0 ? 0 : heads[heads.length - 1]! + 2;
    const at = rows.findIndex((row, i) => i >= from && compact(row) === `${compact(q.header ?? '')}:`);
    if (at < 0) return [];
    heads.push(at);
  }
  if (heads[0] !== 0) return [];
  return heads.map((at, j) => ({ question: questions[j]!.header ?? '', answer: normalize(rows.slice(at + 1, heads[j + 1]).join(' ')) }));
}

/**
 * The rows without the rule Claude draws under the picker in a NAMED session
 * (`/rename`, measured on 2.1.296: `───…─ workspace-identity-card-plan ─` as
 * the grid's last row, under the hint). Only that exact shape is dropped: the
 * last non-blank row, starting at column 0, and exactly as wide as a plain
 * `────` rule row at column 0 elsewhere on the grid (the picker's own). Any
 * other row stays, and a picker with something else under its hint is still
 * not read. Rows are right-trimmed. A permission dialog has the same row there.
 */
export function withoutSessionName(rows: readonly string[]): readonly string[] {
  let last = rows.length - 1;
  while (last >= 0 && !rows[last]!.trim()) last--;
  if (last < 0 || !LABELED_RULE.test(rows[last]!)) return rows;
  const width = [...rows[last]!].length;
  const plainRule = rows.some((row, i) => i !== last && RULE.test(row) && [...row].length === width);
  return plainRule ? rows.slice(0, last) : rows;
}

/**
 * The LAST tab bar drawn right under a `────` rule: its row, its tabs and the
 * row after it, or null. A tab bar on row 0 counts too: its rule scrolled off
 * the top of a short pane. Rows are right-trimmed.
 */
function lastTabBar(rows: readonly string[]): { at: number; tabs: AskPickerTabs; end: number } | null {
  for (let at = rows.length - 1; at >= 0; at--) {
    if (at > 0 && !RULE.test(rows[at - 1]!.trim())) continue;
    const tabs = parseTabBar(rows[at]!);
    if (tabs) return { at, tabs, end: at + 1 };
    const ask = parseAskHeader(rows, at);
    if (ask && at > 0 && ask.tabs.submitTab && ask.tabs.tabs.some((tab) => tab.label.endsWith('…'))) ask.tabs.cutIn = [...rows[at - 1]!].length;
    if (ask) return { at, ...ask };
  }
  return null;
}

/**
 * The AskUserQuestion picker at the bottom of the grid, or null. The picker is
 * the LAST tab bar drawn right under a `────` rule; a question view must end
 * at its bottom rule, a review view with its numbered rows.
 *
 * With no tab bar on the grid at all, a question view that fills the grid
 * from its first text row to the hint is read with `topCut` (the bar scrolled
 * off a short pane). Every rule of the view still holds: the rows from the top
 * to the first option row are the question (no rule among them), then the
 * option rows to the bottom rule, then only the chat row and the hint. Rows
 * above a picker whose bar is gone can only be the picker's own, so whatever
 * else is on screen there reads as question text and fails the question match.
 */
export function parseAskPicker(rawRows: readonly string[]): AskPickerScreen | null {
  const rows = withoutSessionName(rawRows.map((row) => row.replace(/\s+$/, '')));
  const bar = lastTabBar(rows);
  if (bar) {
    const { tabs } = bar;
    let i = bar.end;
    while (i < rows.length && !rows[i]!.trim()) i++;
    if (i >= rows.length) return null;
    if (rows[i]!.trim() === 'Review your answers') return parseReviewView(rows, i + 1, tabs);
    const review = tabs.askHeader && tabs.submitTab ? parseAskReview(rows, i, tabs) : null;
    if (review) return review;
    const view = parseQuestionView(rows, i, tabs);
    if (view) barAt.set(view, bar.at);
    return view;
  }
  const first = rows.findIndex((row) => row.trim().length > 0);
  if (first < 0 || REVIEW_ROWS.has(rows[first]!.trim())) return null;
  const seen: { hint?: string } = {};
  const view = parseQuestionView(rows, first, { tabs: [], submitTab: false, topCut: true }, seen);
  // Without the bar, only the hint says how many questions the picker holds.
  return view && ONE_QUESTION_HINT.test(seen.hint ?? '') && !SEVERAL_QUESTIONS_HINT.test(seen.hint ?? '') ? view : null;
}

/**
 * Some AskUserQuestion picker is still up, even when too little of it is drawn
 * to read (a short pane scrolls its rows): Claude's key hint (`Enter to select
 * · … · Esc to cancel`, or 2.1.339's, which ends `… · esc to cancel`, however
 * many rows a narrow pane wraps it over) among the grid's last rows, a picker
 * the parse reads, a review screen's own rows, or the key row of Claude Code's
 * screen-reader layout, which draws none of them. Biased to "up": a record is
 * never retired on a live picker.
 */
export function askPickerOnScreen(rawRows: readonly string[]): boolean {
  if (parseAskPicker(rawRows) || showsScreenReaderKeyRow(rawRows)) return true;
  const rows = withoutSessionName(rawRows.map((row) => row.replace(/\s+$/, '')))
    .map((row) => normalize(row)).filter((row) => row.length > 0);
  if (rows.some((row) => REVIEW_ROWS.has(row))) return true;
  const tail = rows.slice(-HINT_MAX_ROWS);
  for (let i = 0; i < tail.length; i++) {
    const text = tail.slice(i).join(' ');
    if (HINT.test(text) || ASK_HINT_END.test(text)) return true;
  }
  // The whole hint may be `enter to confirm · esc to cancel`, or its end alone
  // on a very narrow pane, as under other dialogs: with the `Ask` header on
  // screen it is the question's.
  return /(?:^|· )esc to cancel$/i.test(tail[tail.length - 1] ?? '')
    && lastTabBar(withoutSessionName(rawRows.map((row) => row.replace(/\s+$/, ''))))?.tabs.askHeader === true;
}

/** Leading characters a shape names as themselves: picker rules, marks and gutters, never text. */
const SHAPE_MARKS: ReadonlySet<string> = new Set(['─', '❯', '☐', '☒', '✔', '⏺', '│', '●', '→', '←', '⎿', '↓', '·']);

/**
 * The shape of the grid's last `count` rows for a log line, without the rows'
 * text (it is the user's): per row `indent:lead:length`, `_` for a blank row.
 * `lead` is the first character when it is one of the picker's own marks
 * (`─`, `❯`, `☐`, `⏺`, …), `N.` (or `❯N.`) for a numbered option row, `H`
 * for the key hint, else only its class: `a` ASCII, `w` other text.
 * `length` counts characters. Trailing blank rows are not counted in `count`;
 * `+N_` at the end says how many there were.
 */
export function askScreenShape(rawRows: readonly string[], count: number): string {
  let end = rawRows.length;
  while (end > 0 && !rawRows[end - 1]!.trim()) end--;
  const shapes = rawRows.slice(Math.max(0, end - count), end).map((raw) => {
    const row = raw.replace(/\s+$/, '');
    if (!row) return '_';
    const text = row.trimStart();
    const indent = row.length - text.length;
    const option = OPTION_ROW.exec(row.slice(Math.max(0, indent - 2)));
    const first = [...text][0]!;
    const lead = HINT.test(normalize(text)) ? 'H'
      : option ? `${option[1] === '❯ ' ? '❯' : ''}N.`
        : SHAPE_MARKS.has(first) ? first
          : /^[\x21-\x7e]$/.test(first) ? 'a' : 'w';
    return `${indent}:${lead}:${[...row].length}`;
  });
  if (end < rawRows.length) shapes.push(`+${rawRows.length - end}_`);
  return shapes.join(' ');
}

/** A row's text with Claude's reply marker and surrounding whitespace removed. */
const replyText = (row: string): string => normalize(row).replace(/^[⏺●]\s*/, '');

/**
 * The grid shows Claude's own report that the question was declined (Esc at
 * the picker: `⏺ User declined to answer questions` on 2.1.296,
 * `● Declined to answer Claude's questions:` on 2.1.332).
 * Claude draws that reply marker as `⏺` on macOS only and as `●` on Windows
 * and Linux (#3001).
 */
export function askDeclinedOnScreen(rawRows: readonly string[]): boolean {
  return rawRows.some((row) => DECLINED_HEADER.test(replyText(row)));
}

/** Whether a row is the header of Claude's answered report. */
const isAnsweredHeader = (row: string): boolean => ANSWERED_HEADER.test(replyText(row));

/** How many answered blocks ("Answered Claude's questions:") the grid shows. */
export function countAnsweredBlocks(rows: readonly string[]): number {
  return rows.filter(isAnsweredHeader).length;
}

/**
 * What the screen showed right before the key that may close the picker:
 * the last rows drawn above the picker (`anchor`, at most three non-empty
 * rows) and how many answered blocks were on screen. Claude draws the new
 * answered block where the picker was, below the anchor.
 */
export interface AskConfirmBaseline {
  anchor: string[];
  blocks: number;
}

export function askConfirmBaseline(rawRows: readonly string[]): AskConfirmBaseline {
  const rows = rawRows.map((row) => row.replace(/\s+$/, ''));
  const bar = lastTabBar(rows);
  const above = bar && bar.at > 0 ? rows.slice(0, bar.at - 1).filter((row) => row.trim()) : [];
  return { anchor: above.slice(-3), blocks: countAnsweredBlocks(rows) };
}

/** The row after the last place the anchor's rows appear in order (blank rows between them skipped), or -1. */
function afterAnchor(rows: readonly string[], anchor: readonly string[]): number {
  if (anchor.length === 0) return -1;
  const filled: number[] = [];
  rows.forEach((row, i) => { if (row.trim()) filled.push(i); });
  for (let k = filled.length - anchor.length; k >= 0; k--) {
    if (anchor.every((text, j) => rows[filled[k + j]!]!.replace(/\s+$/, '') === text)) {
      return filled[k + anchor.length - 1]! + 1;
    }
  }
  return -1;
}

/**
 * The entries of the LAST "User answered Claude's questions:" block
 * (`· question → answer`, wrapped rows joined with one space), or null.
 */
export function lastAnsweredBlock(rows: readonly string[]): string[] | null {
  let at = -1;
  for (let i = rows.length - 1; i >= 0; i--) {
    if (isAnsweredHeader(rows[i]!)) { at = i; break; }
  }
  if (at < 0) return null;
  const entries: string[][] = [];
  for (let i = at + 1; i < rows.length; i++) {
    const text = rows[i]!.trim();
    if (!text) break;
    const m = ANSWERED_ENTRY.exec(text);
    if (m) entries.push([m[1]!]);
    else if (entries.length > 0) entries[entries.length - 1]!.push(text);
    else return null;
  }
  return entries.length > 0 ? entries.map((e) => normalize(e.join(' '))) : null;
}

/**
 * Whether `text` lists exactly `labels`, each once, joined by commas, in any
 * order (Claude lists a multi-select answer in an order not measured apart
 * from sorted). Compared with every space removed, so a row that wrapped
 * reads the same. In a list Claude quotes an answer that holds a comma or a
 * quote (`Cheese, "plums, \"ripe\""`, measured on 2.1.358), so such a label is
 * also taken in quotes. Null-safe against pathological labels by a work budget.
 */
export function answerListMatches(text: string, labels: readonly string[]): boolean {
  const target = compact(text);
  const wanted = labels.map((label) => (/[",\\]/.test(label) ? [label, JSON.stringify(label)] : [label]).map(compact));
  if (wanted.length === 0 || wanted.some(([label]) => !label)) return false;
  const used = wanted.map(() => false);
  let budget = LIST_MATCH_BUDGET;
  const match = (pos: number, left: number): boolean => {
    if (--budget < 0) return false;
    if (left === 0) return pos === target.length;
    for (let k = 0; k < wanted.length; k++) {
      if (used[k]) continue;
      for (const label of wanted[k]!) {
        if (!target.startsWith(label, pos)) continue;
        const end = pos + label.length;
        if (left > 1 ? target[end] !== ',' : end !== target.length) continue;
        used[k] = true;
        if (match(left > 1 ? end + 1 : end, left - 1)) return true;
        used[k] = false;
      }
    }
    return false;
  };
  return match(0, wanted.length);
}

/**
 * An option row and the rows under it read as exactly this option: whole rows
 * that are its whole label (Claude wraps a long label onto the description's
 * indent), then rows that are its whole description, compared with every
 * space removed. A label Claude cut short does not match.
 */
function sameOption(row: AskPickerRow, option: AskFormQuestion['options'][number]): boolean {
  const rows = [row.label, ...(row.more ?? [])].map(compact);
  const label = compact(option.label);
  const description = compact(option.description ?? '');
  for (let k = 1; k <= rows.length; k++) {
    if (rows.slice(0, k).join('') === label) return rows.slice(k).join('') === description;
  }
  return false;
}

/** Columns a character takes: 2 for a wide one. Errs wide, as ApprovalRegistry's textWidth does. */
const cellsOf = (ch: string): number => ((ch.codePointAt(0) ?? 0) >= 0x1100 ? 2 : 1);

/**
 * `drawn`, a read's text with UNKNOWN_CELL for each cell the read could not
 * see, is `form`, whitespace aside: every known character equal and in order,
 * and each run of unknown cells standing for form characters no wider than the
 * run (an unknown blank stands for nothing). Only an unknown cell is a
 * wildcard, and a known character is never skipped.
 */
function drawnMatches(drawn: string, form: string): boolean {
  const tokens: Array<string | number> = [];
  for (const ch of compact(drawn)) {
    const last = tokens[tokens.length - 1];
    if (ch !== UNKNOWN_CELL) tokens.push(ch);
    else if (typeof last === 'number') tokens[tokens.length - 1] = last + 1;
    else tokens.push(1);
  }
  const want = [...compact(form)];
  const memo = new Map<number, boolean>();
  const from = (t: number, f: number): boolean => {
    if (t === tokens.length) return f === want.length;
    const key = t * (want.length + 1) + f;
    const known = memo.get(key);
    if (known !== undefined) return known;
    const token = tokens[t]!;
    let ok = false;
    if (typeof token === 'string') {
      ok = want[f] === token && from(t + 1, f + 1);
    } else {
      for (let g = f, width = 0; !ok; g++) {
        ok = from(t + 1, g);
        if (g >= want.length) break;
        width += cellsOf(want[g]!);
        if (width > token) break;
      }
    }
    memo.set(key, ok);
    return ok;
  };
  return from(0, 0);
}

/**
 * An option's rows as `unknown` draws them (its label from its column, then
 * `more`; in the preview layout each cut at the box's column), or null. No
 * rows (which match no option) when an unknown row does not split there.
 */
function drawnOptionRows(row: AskPickerRow, unknown: readonly string[]): string[] | null {
  const at = optionAt.get(row);
  if (!at) return null;
  const rows = [at.row, ...at.more].map((r) => (at.cut === undefined ? unknown[r] ?? '' : leftOfColumn(unknown[r] ?? '', at.cut)));
  if (rows.some((r) => r === null)) return [];
  return [rows[0]!.slice(at.col), ...(rows.slice(1) as string[])];
}

/** How many of `rows` are the option's label when they read as `option`; 0 when they do not. */
function drawnOptionLabelRows(rows: readonly string[], option: AskFormQuestion['options'][number]): number {
  for (let k = 1; k <= rows.length; k++) {
    if (drawnMatches(rows.slice(0, k).join(''), option.label) && drawnMatches(rows.slice(k).join(''), option.description ?? '')) return k;
  }
  return 0;
}

/** The labels an answer shows as: the chosen options' labels, then the free text. */
export function answerLabels(question: AskFormQuestion, answer: AskAnswer): string[] {
  return [
    ...question.options.filter((o) => answer.keys.includes(o.key)).map((o) => o.label),
    ...(answer.other !== undefined ? [answer.other] : []),
  ];
}

/**
 * Tab `j` of `screen` is question `j` of the form. A picker whose tab bar
 * scrolled off (`topCut`) matches only a form of ONE single-select question:
 * for that shape the bar carries nothing the rest of the view does not prove
 * while the picker is up (its one tab is unanswered until the digit that
 * closes the picker; it draws no Submit tab), except the header label, which
 * names the question and does not change what a key does. Several questions
 * (which tab is current, which are answered) or a multi-select (its Submit
 * tab and review) still need the bar.
 */
function tabsMatch(screen: AskPickerScreen, questions: readonly AskFormQuestion[], unknown?: readonly string[]): boolean {
  if (screen.topCut) return questions.length === 1 && questions[0]!.multiSelect !== true;
  // A read with unknown cells: the bar's labels as drawn, split at its marks.
  const bar = unknown && screen.view === 'question' ? barAt.get(screen) : undefined;
  // (2.1.339's tabs have no marks to split at: only its one header is read so.)
  const ask = screen.askHeader === true;
  const drawn = bar === undefined || (ask && screen.tabs.length > 1) ? null : (unknown![bar] ?? '').split(/([☐☒✔])/);
  const drawnTab = (j: number): string => (ask ? unknown![bar!]!.slice('  Ask · '.length) : (drawn?.[2 * j + 2] ?? '').replace(/→\s*$/, ''));
  // A cut label names the header it starts. The review shows the header whole:
  // one it would have to wrap is not read there, so it is not taken here.
  const cutOf = (label: string, header: string): boolean => screen.cutIn !== undefined
    && label.endsWith('…') && columnsOf(label) >= ASK_TAB_CUT_MIN
    && header.startsWith(label.slice(0, -1)) && columnsOf(header) + 1 <= screen.cutIn - 2 * ASK_INDENT.length;
  return screen.tabs.length === questions.length
    && screen.tabs.every((tab, j) => tab.label === normalize(questions[j]!.header ?? '')
      || cutOf(tab.label, normalize(questions[j]!.header ?? ''))
      || (drawn !== null && drawnMatches(drawnTab(j), questions[j]!.header ?? '')))
    && (questions.length > 1
      ? screen.submitTab
      // One question: a multi-select draws the Submit tab (measured on 2.1.288);
      // the bar without it is still read as the same picker.
      : !screen.submitTab || questions[0]!.multiSelect === true);
}

/**
 * Does the screen show exactly what `expect` says? `closed` and
 * `review-or-closed` are judged by `answersConfirmed` instead (never here).
 *
 * A question view must be question `q` (its whole text, and its options by key
 * and label, the free-text row last), the tabs before it answered and the ones
 * after it not (the current tab's own mark is not checked: when it turns is
 * not measured for every shape), the cursor where `expect` puts it, exactly
 * the expected boxes ticked, and the free-text row showing its placeholder or
 * exactly the typed text. A `preview` question must be drawn side by side
 * (and only it): its options by key and label alone, no free-text row. A
 * review view must list every question with the answer given, and offer
 * `1. Submit answers` / `2. Cancel`.
 *
 * `unknown` (a read's rows with UNKNOWN_CELL for each cell it could not see):
 * a question view's texts (its header, question, options and free-text row)
 * may hold unknown cells, matched by drawnMatches. Its marks, digits and cursor
 * are read as drawn.
 */
export function askScreenMeets(
  screen: AskPickerScreen | null,
  expect: AskExpectation,
  questions: readonly AskFormQuestion[],
  answers: readonly AskAnswer[],
  unknown?: readonly string[],
): boolean {
  return askScreenRead(screen, expect, questions, answers, unknown) === 'meets';
}

/**
 * askScreenMeets, and `unknown` when the screen meets `expect` only with an
 * unknown cell in the label of an option the answer chooses on this question,
 * or with a question that, read through its unknown cells, is another
 * question of the form too: a key is never sent for a choice, or on a
 * question, the read could not see whole.
 */
function askScreenRead(
  screen: AskPickerScreen | null,
  expect: AskExpectation,
  questions: readonly AskFormQuestion[],
  answers: readonly AskAnswer[],
  unknown?: readonly string[],
): 'meets' | 'differs' | 'unknown' {
  const no = 'differs';
  if (!screen || !tabsMatch(screen, questions, unknown)) return no;
  if (expect.view === 'review') {
    if (screen.view !== 'review') return no;
    const entries = screen.stacked ? stackedEntries(screen.stacked, questions) : screen.entries;
    if (entries.length !== questions.length) return no;
    if (!screen.tabs.every((tab) => tab.answered)) return no;
    const [submit, cancel] = screen.rows;
    if (screen.rows.length !== 2 || submit?.key !== ASK_KEY_REVIEW_SUBMIT || submit.label !== 'Submit answers'
      || cancel?.key !== '2' || cancel.label !== 'Cancel') {
      return no;
    }
    return questions.every((q, j) => sameQuestionText(entries[j]!.question, screen.askHeader ? q.header ?? '' : q.text)
      && answerListMatches(entries[j]!.answer, answerLabels(q, answers[j]!))) ? 'meets' : no;
  }
  if (expect.view !== 'question' || screen.view !== 'question') return no;
  const question = questions[expect.q];
  if (!question) return no;
  const at = unknown ? questionAt.get(screen) : undefined;
  const drawnQuestion = at && at.rows.map((r) => (at.gutter ? (unknown![r] ?? '').replace(/^(\s*)│ ?/, '$1') : unknown![r] ?? '')).join('');
  const shows = (text: string) => sameQuestionText(screen.question, text) || (!!drawnQuestion && drawnMatches(drawnQuestion, text));
  if (!shows(question.text)) return no;
  // Read through unknown cells, the question must read as no other question
  // of the form: `Approve` and two unseen cells is `Approve?` and `Approved?`.
  if (!sameQuestionText(screen.question, question.text) && questions.some((q, j) => j !== expect.q && shows(q.text))) return 'unknown';
  if (!screen.tabs.every((tab, j) => j === expect.q || tab.answered === j < expect.q)) return no;
  if (screen.multiSelect !== question.multiSelect) return no;
  if (question.multiSelect ? !screen.submitRow : !!screen.submitRow) return no;
  // The row reads `Next` where another question follows and `Submit` on the
  // last one (measured on 2.1.288).
  if (screen.submitRow && screen.submitRow.next !== expect.q < questions.length - 1) return no;
  // The preview layout (the form says which questions Claude draws it for)
  // shows labels only, and no free-text row.
  const preview = screen.preview === true;
  if (preview !== (question.preview === true)) return no;
  const otherKey = String(question.options.length + 1);
  if (screen.options.length !== question.options.length + (preview ? 0 : 1)) return no;
  // With unknown cells, the rows of each option's label as drawn.
  const labelRows = new Map<string, string[]>();
  const rowsMatch = question.options.every((option, j) => {
    const o = preview ? { key: option.key, label: option.label } : option;
    const row = screen.options[j]!;
    if (row.key !== o.key) return false;
    const drawn = unknown ? drawnOptionRows(row, unknown) : null;
    if (!drawn) return sameOption(row, o);
    const k = drawnOptionLabelRows(drawn, o);
    labelRows.set(o.key, drawn.slice(0, k));
    return k > 0;
  });
  if (!rowsMatch) return no;
  const chosen = answers[expect.q]?.keys ?? [];
  if (preview) {
    if (expect.other !== null || expect.checked.length > 0) return no;
    if (screen.options.find((o) => o.cursor)?.key !== expect.cursor) return no;
    return chosen.some((key) => labelRows.get(key)?.some((row) => row.includes(UNKNOWN_CELL))) ? 'unknown' : 'meets';
  }
  const free = screen.options[screen.options.length - 1]!;
  if (free.key !== otherKey || (free.more ?? []).length > 0) return no;
  const drawnFree = unknown ? drawnOptionRows(free, unknown)?.[0] : undefined;
  const freeShows = (text: string) => compact(free.label) === compact(text) || (drawnFree !== undefined && drawnMatches(drawnFree, text));
  if (expect.other === null
    ? !FREE_TEXT_PLACEHOLDER.test(free.label) && !['Type something.', 'Type something', 'Type something else'].some(freeShows)
    : !freeShows(expect.other)) {
    return no;
  }
  if (question.multiSelect) {
    const ticked = screen.options.filter((o) => o.checked).map((o) => o.key).sort();
    if (ticked.join(',') !== [...expect.checked].sort().join(',')) return no;
  } else if (expect.checked.length > 0) {
    return no;
  }
  const cursorOk = expect.cursor === 'submit'
    ? screen.submitRow?.cursor === true
    : screen.options.find((o) => o.cursor)?.key === expect.cursor;
  if (!cursorOk) return no;
  return chosen.some((key) => labelRows.get(key)?.some((row) => row.includes(UNKNOWN_CELL))) ? 'unknown' : 'meets';
}

/** The screen is this prompt's review (its tabs, every one answered), whatever answers it lists. */
export function askReviewOf(screen: AskPickerScreen | null, questions: readonly AskFormQuestion[]): boolean {
  return !!screen && screen.view === 'review' && tabsMatch(screen, questions) && screen.tabs.every((tab) => tab.answered);
}

/**
 * The picker as it is drawn before anyone touched it: the first question,
 * no tab answered, the cursor on its first option, nothing ticked, the
 * free-text row empty.
 */
export function askPickerUntouched(screen: AskPickerScreen | null, questions: readonly AskFormQuestion[], unknown?: readonly string[]): boolean {
  return askPickerUntouchedRead(screen, questions, unknown, []) === 'meets';
}

/**
 * askPickerUntouched, read for an answer about to be sent: `unknown` when the
 * picker is untouched only with an unknown cell in the label of an option
 * `answers` chooses on the first question (see askScreenRead).
 */
export function askPickerUntouchedRead(
  screen: AskPickerScreen | null,
  questions: readonly AskFormQuestion[],
  unknown: readonly string[] | undefined,
  answers: readonly AskAnswer[],
): 'meets' | 'differs' | 'unknown' {
  if (!screen || !screen.tabs.every((tab) => !tab.answered)) return 'differs';
  return askScreenRead(screen, { view: 'question', q: 0, cursor: '1', checked: [], other: null }, questions, answers, unknown);
}

/**
 * Has the answer landed, as far as the screen can tell? This prompt's picker
 * is gone (another prompt's may already be up: Claude can ask a follow-up at
 * once), and a "User answered Claude's questions:" block drawn after the
 * last key lists every question with exactly the answer given. A block
 * counts as new when it is below the baseline's anchor (the rows that were
 * above the picker); when the anchor is no longer on screen, only when there
 * are more blocks than before. An older block for the same question can
 * still be on screen, above the anchor.
 */
export function answersConfirmed(
  rows: readonly string[],
  baseline: AskConfirmBaseline,
  questions: readonly AskFormQuestion[],
  answers: readonly AskAnswer[],
): boolean {
  const picker = parseAskPicker(rows);
  // A bar-less picker is this prompt's only when it shows this question: a
  // follow-up question can be up at once.
  const ours = !!picker && tabsMatch(picker, questions)
    && (!picker.topCut || (picker.view === 'question' && sameQuestionText(picker.question, questions[0]!.text)));
  if (ours) return false;
  const from = afterAnchor(rows, baseline.anchor);
  if (from < 0 && countAnsweredBlocks(rows) <= baseline.blocks) return false;
  const block = lastAnsweredBlock(from < 0 ? rows : rows.slice(from));
  if (!block || block.length !== questions.length) return false;
  return questions.every((q, j) => {
    // `question → answer`, compared with every space removed (see sameQuestionText).
    const entry = compact(block[j]!);
    const head = `${compact(q.text)}→`;
    return entry.startsWith(head) && answerListMatches(entry.slice(head.length), answerLabels(q, answers[j]!));
  });
}

/**
 * The keys that put `answers` into the untouched picker, each with what the
 * screen must show once it has drawn. Follows the measured order: on a
 * multi-select, the chosen options' digits (the cursor stays on row 1), then
 * for free text the free-text row's digit (ticks it), `↓` one row at a time
 * onto it, the text as one bracketed paste, `↓` onto the Submit row and Enter;
 * without free text `↓` through the rows onto the Submit row and Enter. On a
 * single-select, the option's digit, or the free-text row's digit (the
 * cursor moves into its field), the paste and Enter. Several questions end on
 * the review screen and its `1`.
 */
export function askAnswerSteps(questions: readonly AskFormQuestion[], answers: readonly AskAnswer[]): AskStep[] {
  const steps: AskStep[] = [];
  const count = questions.length;
  const paste = (text: string): string => `\x1b[200~${text}\x1b[201~`;
  // What the screen shows once question `i` is answered and the picker moves on.
  const next = (i: number): AskExpectation => {
    if (i < count - 1) return { view: 'question', q: i + 1, cursor: '1', checked: [], other: null };
    if (count > 1) return { view: 'review' };
    return questions[i]!.multiSelect ? { view: 'review-or-closed' } : { view: 'closed' };
  };
  questions.forEach((question, i) => {
    const answer = answers[i]!;
    const otherKey = String(question.options.length + 1);
    const keys = [...answer.keys].sort((a, b) => Number(a) - Number(b));
    const at = (cursor: string, checked: readonly string[], other: string | null): AskExpectation =>
      ({ view: 'question', q: i, cursor, checked: [...checked], other });
    if (question.multiSelect) {
      const checked: string[] = [];
      for (const key of keys) {
        checked.push(key);
        steps.push({ key, expect: at('1', checked, null) });
      }
      if (answer.other !== undefined) {
        checked.push(otherKey);
        steps.push({ key: otherKey, expect: at('1', checked, null) });
      }
      for (let row = 2; row <= question.options.length + 1; row++) {
        steps.push({ key: ASK_KEY_DOWN, expect: at(String(row), checked, null) });
      }
      if (answer.other !== undefined) steps.push({ key: paste(answer.other), expect: at(otherKey, checked, answer.other) });
      steps.push({ key: ASK_KEY_DOWN, expect: at('submit', checked, answer.other ?? null) });
      steps.push({ key: ASK_KEY_ENTER, expect: next(i) });
    } else if (question.preview) {
      // The preview layout (measured on 2.1.311): a digit only moves the
      // cursor, Enter selects. The cursor starts on option 1.
      if (keys[0] !== '1') steps.push({ key: keys[0]!, expect: at(keys[0]!, [], null) });
      steps.push({ key: ASK_KEY_ENTER, expect: next(i) });
    } else if (answer.other !== undefined) {
      steps.push({ key: otherKey, expect: at(otherKey, [], null) });
      steps.push({ key: paste(answer.other), expect: at(otherKey, [], answer.other) });
      steps.push({ key: ASK_KEY_ENTER, expect: next(i) });
    } else {
      steps.push({ key: keys[0]!, expect: next(i) });
    }
  });
  const last = steps[steps.length - 1]!.expect.view;
  if (last === 'review' || last === 'review-or-closed') {
    steps.push({ key: ASK_KEY_REVIEW_SUBMIT, expect: { view: 'closed' } });
  }
  return steps;
}
