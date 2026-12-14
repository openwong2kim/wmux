// The approval screen patterns, in one table (#1904, screen detection as data).
// A leaf module: type-only imports, so no import cycle can leave a reader with
// an undefined pattern (`'x'.match(undefined)` matches, so that would fail
// open on a keystroke path). Pure and dependency-free: main, the daemon and
// the renderer all bundle it.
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

import type { AgentSlug } from '../agentIdentity';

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

export interface ApprovalRule {
  readonly agents: readonly AgentSlug[];
  readonly reader: ApprovalReader;
  readonly kind: ApprovalKind;
  readonly pattern: RegExp;
}

export const APPROVAL_RULES = Object.freeze({
  'claude.line.proceed': { agents: ['claude', 'openclaude'], reader: 'line', kind: 'question', pattern: /^[\s│║┃═━─┄┅┆┇┈┉╭╮╯╰╔╗╝╚┌┐┘└·]*Do\s*you\s*want\s*to\s*proceed\?[\s│║┃═━─┄┅┆┇┈┉╭╮╯╰╔╗╝╚┌┐┘└·]*$/ },
  'claude.line.allowTool': { agents: ['claude', 'openclaude'], reader: 'line', kind: 'question', pattern: /^[\s│║┃═━─┄┅┆┇┈┉╭╮╯╰╔╗╝╚┌┐┘└·]*Allow\s*tool\s*use\s*for\s*(?:[A-Z][A-Za-z]+|mcp__[A-Za-z0-9-]+__[A-Za-z0-9_-]+)\??[\s│║┃═━─┄┅┆┇┈┉╭╮╯╰╔╗╝╚┌┐┘└·]*$/ },
  'claude.line.editQuestion': { agents: ['claude', 'openclaude'], reader: 'line', kind: 'question', pattern: /^[\s│║┃═━─╌╍┄┅┆┇┈┉╭╮╯╰╔╗╝╚┌┐┘└·]*Do\s*you\s*want\s*to\s*(?:create|overwrite|make\s*this\s*edit\s*to)\s*\S[^?]*\?[\s│║┃═━─╌╍┄┅┆┇┈┉╭╮╯╰╔╗╝╚┌┐┘└·]*$/ },
  'claude.line.editVerb': { agents: ['claude', 'openclaude'], reader: 'line', kind: 'question', pattern: /^[\s│║┃═━─╌╍┄┅┆┇┈┉╭╮╯╰╔╗╝╚┌┐┘└·]*Do\s*you\s*want\s*to\s*(?:create|overwrite|make\s*this\s*edit\s*to)[\s│║┃═━─╌╍┄┅┆┇┈┉╭╮╯╰╔╗╝╚┌┐┘└·]*$/ },
  'codex.line.runCommand': { agents: ['codex'], reader: 'line', kind: 'question', pattern: /^\s*Would you like to run the following command\?\s*$/ },
  'codex.line.makeEdits': { agents: ['codex'], reader: 'line', kind: 'question', pattern: /^\s*Would you like to make the following edits\?\s*$/ },
  'qwen.line.waiting': { agents: ['qwen'], reader: 'line', kind: 'question', pattern: /(?<=^[⠀-⣿]\s*)Waiting\s*for\s*user\s*confirmation\.\.\.$/ },
  'qwen.screen.end': { agents: ['qwen'], reader: 'screen', kind: 'end', pattern: /^[\u2800-\u28ff]\s*Waiting\s+for\s+user\s+confirmation\.\.\.$/ },
  'qwen.screen.question': { agents: ['qwen'], reader: 'screen', kind: 'question', pattern: /^(?:Allow execution of: .+[?…]|Apply this change\?)$/ },
  'codex.screen.question': { agents: ['codex'], reader: 'screen', kind: 'question', pattern: /^Would you like to (?:run the following command|make the following edits)\?$/ },
  'codex.screen.end': { agents: ['codex'], reader: 'screen', kind: 'end', pattern: /^Press enter to confirm or esc to cancel$/i },
  'opencode.screen.footer': { agents: ['opencode'], reader: 'screen', kind: 'end', pattern: /^Allow once\s+Allow always\s+Reject\s+ctrl\+f fullscreen\s+⇆ select\s+enter confirm$/i },
  'claude.onScreen.boxRule': { agents: ['claude'], reader: 'onScreen', kind: 'rule', pattern: /^─{8,}\s*$/ },
  'claude.onScreen.boxPrompt': { agents: ['claude'], reader: 'onScreen', kind: 'prompt', pattern: /^[❯>](?:\s|$)/ },
  'claude.onScreen.choiceRow': { agents: ['claude'], reader: 'onScreen', kind: 'option', pattern: /^\s*\d{1,2}[.)]\s+\S/ },
  'claude.screenReader.keyStart': { agents: ['claude'], reader: 'screenReader', kind: 'key', pattern: /^(?:Select with numbers\b|Enter y\/n:)/ },
  'claude.screenReader.yesNoRow': { agents: ['claude'], reader: 'screenReader', kind: 'key', pattern: /^Entery\/n:\S?$/ },
  'claude.screenReader.keyHint': { agents: ['claude'], reader: 'screenReader', kind: 'end', pattern: /^(?:Enter to confirm · )?Esc to cancel$/ },
  'claude.screenReader.transcriptRow': { agents: ['claude'], reader: 'screenReader', kind: 'transcript', pattern: /^(?:you|claude|tool|tool error): / },
} as const satisfies Readonly<Record<string, ApprovalRule>>);

export type ApprovalRuleId = keyof typeof APPROVAL_RULES;

/** One rule's pattern, by its id. */
export function approvalPattern(id: ApprovalRuleId): RegExp {
  return APPROVAL_RULES[id].pattern;
}
