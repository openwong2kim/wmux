// The "turn is running" screen-row patterns the readers match, in one table
// (#1904, screen detection as data; the rows are in rules.json). Pure and
// dependency-free: main, the daemon and the renderer all bundle it.
//
// A row is data, not logic: which agent draws it, which reader matches it,
// what it says about the turn, and the pattern. What a reader does with a
// match stays in the reader; behaviour keys off `kind`, never a display
// string. There are no user-editable rules.
//
// Patterns are kept byte for byte as each reader had them.
// main/pty/__tests__/spinnerCorpus.test.ts pins every reading of every
// recorded and edge screen.
//
// Codex's status row has two rows, not one: chatScreenGate's (`codex.gate`)
// starts at the `•` glyph, ends the row at the `)`, and ignores case;
// the provider-wait scanner's (`codex.wait`) takes any one glyph, requires
// the `(Ns •` timer, does not anchor the end, and is case-sensitive. Merging
// them would change what one of the two readers accepts.

import { SCREEN_RULES_FILE, screenRuleTable, type ScreenRule } from './table';

/** Which reader a rule feeds. */
export type SpinnerReader =
  /** AgentDetector line patterns over the output stream. */
  | 'line'
  /** daemon/transcript/chatScreenGate: gates a chat send and a Stop. */
  | 'gate'
  /** shared/providerWait: a live status row ends a provider wait. */
  | 'wait';

/** What a match says about the turn. */
export type SpinnerKind =
  /** The turn is running. */
  | 'running'
  /** The answer is complete; the turn is winding down. */
  | 'ending';

export type SpinnerRule = ScreenRule<SpinnerReader, SpinnerKind>;

const ROWS = SCREEN_RULES_FILE.tables.spinner;
export type SpinnerRuleId = keyof typeof ROWS;

export const SPINNER_RULES = screenRuleTable<SpinnerRuleId, SpinnerReader, SpinnerKind>(ROWS);

/** One rule's pattern, by its id. */
export function spinnerPattern(id: SpinnerRuleId): RegExp {
  return SPINNER_RULES[id].pattern;
}
