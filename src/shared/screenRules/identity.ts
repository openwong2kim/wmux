// The identity/banner patterns the detector opens an agent's gate on and its
// chrome checks match, in one table (#1904, screen detection as data; the rows
// are in rules.json). Pure and dependency-free: main, the daemon and the renderer all bundle it.
//
// A row is data, not logic: which agent draws it, which reader matches it,
// what part of the screen it is, and the pattern. The gates' logic stays in
// AgentDetector: checkGates (the Claude and Kiro compound gates, the Grok,
// Kiro, Claude and Codex special cases, which agent may take a pane another
// owns), every chrome check's boolean composition, and the cross-agent helpers
// (CHROME_NOISE_RE, SOURCE_LINE_RE, visibleChrome, the box-drawing checks,
// Grok's stateful `g` scan). There are no user-editable rules.
//
// Patterns are kept byte for byte as AgentDetector had them.
// main/pty/__tests__/gateCorpus.test.ts pins every reading of every recorded
// and synthetic feed, takeover pairs included. The native prefilter's hint
// strings (GATE_HINTS, the profile hints, HINT_FINALS) are not derived from
// this table and do not change with it.

import { SCREEN_RULES_FILE, screenRuleTable, type ScreenRule } from './table';

/** Which reader a rule feeds. */
export type IdentityReader =
  /** An AGENT_PATTERNS gate (or a compound gate's piece) in checkGates. */
  | 'gate'
  /** A line-level chrome check behind a gate. */
  | 'chrome';

/** What part of the screen a rule matches. */
export type IdentityKind = 'banner' | 'prompt' | 'title' | 'footer' | 'hint';

export type IdentityRule = ScreenRule<IdentityReader, IdentityKind>;

const ROWS = SCREEN_RULES_FILE.tables.identity;
export type IdentityRuleId = keyof typeof ROWS;

export const IDENTITY_RULES = screenRuleTable<IdentityRuleId, IdentityReader, IdentityKind>(ROWS);

/** One rule's pattern, by its id. */
export function identityPattern(id: IdentityRuleId): RegExp {
  return IDENTITY_RULES[id].pattern;
}
