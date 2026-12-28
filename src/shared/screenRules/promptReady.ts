// The "ready for a prompt" patterns the readers match against screen text, in
// one table (#1904, screen detection as data; the rows are in rules.json).
// Pure and dependency-free: main, the daemon and the renderer all bundle it.
//
// A row is data, not logic: which agent draws it, which reader matches it,
// what part of the screen it is, and the pattern. What a reader does with a
// match stays in the reader; behaviour keys off `kind`, never a display
// string. There are no user-editable rules.
//
// Patterns are kept byte for byte as each reader had them.
// main/pty/__tests__/promptReadyCorpus.test.ts pins every reading of every
// recorded and edge screen; the composer rows decide when deliverChatPrompt
// types a message into a pane, so not one of them may move.

import { SCREEN_RULES_FILE, screenRuleTable, type ScreenRule } from './table';

/** Which reader a rule feeds. */
export type PromptReadyReader =
  /** AgentDetector line patterns over the output stream. */
  | 'line'
  /** deliverChatPrompt's composer checks (daemon/transcript). */
  | 'composer'
  /** The first-run folder-trust watch (shared/agentFirstRun). */
  | 'watch';

/** What part of the screen a rule matches. */
export type PromptReadyKind = 'prompt' | 'empty' | 'rule' | 'continuation' | 'footer' | 'hint' | 'composer';

export type PromptReadyRule = ScreenRule<PromptReadyReader, PromptReadyKind>;

const ROWS = SCREEN_RULES_FILE.tables.promptReady;
export type PromptReadyRuleId = keyof typeof ROWS;

export const PROMPT_READY_RULES = screenRuleTable<PromptReadyRuleId, PromptReadyReader, PromptReadyKind>(ROWS);

/** One rule's pattern, by its id. */
export function promptPattern(id: PromptReadyRuleId): RegExp {
  return PROMPT_READY_RULES[id].pattern;
}
