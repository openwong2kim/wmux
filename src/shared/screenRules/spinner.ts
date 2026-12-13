// The "turn is running" screen-row patterns the readers match, in one table
// (#1904, screen detection as data). Pure and dependency-free: main, the
// daemon and the renderer all bundle it.
//
// A row is data, not logic: which agent draws it, which reader matches it,
// what it says about the turn, and the pattern. What a reader does with a
// match stays in the reader; behaviour keys off `kind`, never a display
// string. Built-in rules are a TS literal so each keeps the comment with its
// capture; there are no user-editable rules.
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

import type { AgentSlug } from '../agentIdentity';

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

export interface SpinnerRule {
  readonly agents: readonly AgentSlug[];
  readonly reader: SpinnerReader;
  readonly kind: SpinnerKind;
  readonly pattern: RegExp;
}

export const SPINNER_RULES = {
  // ── Claude Code ─────────────────────────────────────────────────────────
  /** The live spinner row: a spinner glyph, a gerund ending in `…`, and a
   *  parenthesised counter carrying elapsed time or tokens, e.g.
   *  `✻ Embellishing… (1s · ↓ 25 tokens · thinking with medium effort)`,
   *  `✢ Ruminating… (8s · ↓ 238 tokens)`,
   *  `✢ Onioning… (running UserPromptSubmit hook · 0s)`.
   *  The finished-turn summary (`✻ Worked for 12s`) has no `…(` and never
   *  matches. Claude Code does not draw `esc to interrupt` (#935). */
  'claude.gate.running': { agents: ['claude'], reader: 'gate', kind: 'running', pattern: /^[✻✶✳✢✽] ?\S[^(]*… ?\((?:[^)]*[\s(·])?(?:\d+[hms]\b|[\d.]+k? tokens\b)/ },
  /** Claude Code runs its Stop hooks after the answer is complete, still
   *  under the spinner row and title (`Musing… (running Stop hooks… 0/2 ·
   *  2s)`, ~180 ms in the capture before the title turns `✳`). */
  'claude.gate.stopHook': { agents: ['claude'], reader: 'gate', kind: 'ending', pattern: /\brunning Stop hooks?\b/ },

  // ── Codex CLI ───────────────────────────────────────────────────────────
  /** The status row, e.g. `• Working (1s • esc to interrupt)`. */
  'codex.gate.running': { agents: ['codex'], reader: 'gate', kind: 'running', pattern: /^•\s.*\besc to interrupt\)\s*$/i },
  /** Any live status row other than a reconnect (a header, its timer and the
   *  interrupt hint): Codex is working again. The hint keeps transcript rows out. */
  'codex.wait.running': { agents: ['codex'], reader: 'wait', kind: 'running', pattern: /^(?:\S\s+)?[^()]{1,80}\s\((?:\d+h\s+)?(?:\d+m\s+)?\d+s\s+•[^)]*\bto interrupt\)/ },

  // ── Qwen Code ───────────────────────────────────────────────────────────
  /** The spinner row `⠸ <phrase>... (1s · ↓ 8 tokens · esc to cancel)` while
   *  a turn runs (0.26.1 live capture); its counters change every frame. */
  'qwen.line.running': { agents: ['qwen'], reader: 'line', kind: 'running', pattern: /(?<=\(\d+[smh]\b[^()]*)·\s*esc\s*to\s*cancel\)$/ },

  // ── Antigravity CLI (agy) ───────────────────────────────────────────────
  'agy.line.running': { agents: ['agy'], reader: 'line', kind: 'running', pattern: /^\s*esc\s*to\s*cancel/ },
} as const satisfies Readonly<Record<string, SpinnerRule>>;

export type SpinnerRuleId = keyof typeof SPINNER_RULES;

/** One rule's pattern, by its id. */
export function spinnerPattern(id: SpinnerRuleId): RegExp {
  return SPINNER_RULES[id].pattern;
}
