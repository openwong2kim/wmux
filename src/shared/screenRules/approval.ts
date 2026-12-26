// The approval screen patterns, in one table (#1904, screen detection as data;
// the rows are in rules.json). It imports only that table, so no import cycle
// can leave a reader with an undefined pattern (`'x'.match(undefined)`
// matches, so that would fail open on a keystroke path). Pure and
// dependency-free: main, the daemon and the renderer all bundle it.
//
// A row is data, not logic: which agent draws it, which reader matches it,
// what part of the dialog it is, and the pattern, byte for byte as its reader
// had it. Only rows that answer "is this row part of an approval dialog" are
// here. Everything that picks or sends a key stays code in its reader:
// approvalKeystrokes.ts entirely; terminalPromptParse.ts entirely (its option,
// title and command rows are read by capture position, BOX_EDGE is global,
// and PLAIN_YES/PLAIN_NO/LASTING_RULE/PLAN_MODE_SWITCH/BOX_TOOLS decide a
// choice); screenReaderKeyRow's SR_NUMBERS_ROW (capture groups); the detector's
// DIALOG_* builders, its key-row hint and HINT_FINALS; approvalScreen's
// choice-dialog option/selected rows. There are no user-editable rules.
//
// Detector rows carry no capture group: processLine reports `match[1] ||
// message`, so a group would change the message. One row may serve two
// profiles (Claude Code and OpenClaude draw the same dialog); each profile
// still lists it at its own position, since the first match wins.
// main/pty/__tests__/approvalCorpus.os.test.ts pins every reading, down to the
// bytes a choice would write.

import { SCREEN_RULES_FILE, screenRuleTable, type ScreenRule } from './table';

/** Which reader a rule feeds. */
export type ApprovalReader =
  /** AgentDetector line patterns over the output stream. */
  | 'line'
  /** main/pty/approvalScreen: a choice dialog on the rendered screen. */
  | 'screen'
  /** daemon/approvals/approvalOnScreen: is a dialog open below the input box. */
  | 'onScreen'
  /** daemon/approvals/screenReaderKeyRow: the screen-reader layout's key row. */
  | 'screenReader';

/** What part of a dialog a rule matches. */
export type ApprovalKind = 'question' | 'end' | 'rule' | 'prompt' | 'option' | 'key' | 'transcript';

export type ApprovalRule = ScreenRule<ApprovalReader, ApprovalKind>;

const ROWS = SCREEN_RULES_FILE.tables.approval;
export type ApprovalRuleId = keyof typeof ROWS;

export const APPROVAL_RULES = screenRuleTable<ApprovalRuleId, ApprovalReader, ApprovalKind>(ROWS);

/** One rule's pattern, by its id. */
export function approvalPattern(id: ApprovalRuleId): RegExp {
  return APPROVAL_RULES[id].pattern;
}
