// The folder-trust prompt patterns every reader matches against screen text,
// in one table (#1904, screen detection as data; the rows are in rules.json).
// Pure and dependency-free: main, the daemon and the renderer all bundle it.
//
// A row is data, not logic: which agent asks, which reader matches it, what
// part of the dialog it is, and the pattern. What a reader does with a match
// stays in the reader; behaviour keys off `kind`, never a display string.
// There are no user-editable rules (a slow pattern could stall the event
// loop, and a forged awaiting_input could drive auto-answers).
//
// Patterns are kept byte for byte as each reader had them, including the
// small differences between readers (a box border tolerated between words,
// a row anchored or not): __tests__/trustPromptCorpus.test.ts pins every
// reading of every recorded screen.

import { SCREEN_RULES_FILE, screenRuleTable, type ScreenRule } from './table';

/** Which reader a rule feeds. */
export type TrustPromptReader =
  /** AgentDetector quiet recovery off the grid (`approvalReady`). */
  | 'ready'
  /** AgentDetector line patterns over the output stream. */
  | 'line'
  /** AgentDetector's line-level chrome check (isCodexChrome). */
  | 'chrome'
  /** The per-agent screen-approval readers (main/pty/approvalScreen.ts). */
  | 'screen'
  /** The shared headlines (shared/folderTrustWording.ts): first-run
   *  classifiers and the input guard's trust reader. */
  | 'headline';

/** What part of the dialog a rule matches. */
export type TrustPromptKind = 'question' | 'end' | 'footer' | 'headline';

export type TrustPromptRule = ScreenRule<TrustPromptReader, TrustPromptKind>;

const ROWS = SCREEN_RULES_FILE.tables.trustPrompt;
export type TrustPromptRuleId = keyof typeof ROWS;

export const TRUST_PROMPT_RULES = screenRuleTable<TrustPromptRuleId, TrustPromptReader, TrustPromptKind>(ROWS);

/** One rule's pattern, by its id. */
export function trustPattern(id: TrustPromptRuleId): RegExp {
  return TRUST_PROMPT_RULES[id].pattern;
}
