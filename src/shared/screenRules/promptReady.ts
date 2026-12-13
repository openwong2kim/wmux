// The "ready for a prompt" patterns the readers match against screen text, in
// one table (#1904, screen detection as data). Pure and dependency-free:
// main, the daemon and the renderer all bundle it.
//
// A row is data, not logic: which agent draws it, which reader matches it,
// what part of the screen it is, and the pattern. What a reader does with a
// match stays in the reader; behaviour keys off `kind`, never a display
// string. Built-in rules are a TS literal so each keeps the comment with its
// capture; there are no user-editable rules.
//
// Patterns are kept byte for byte as each reader had them.
// main/pty/__tests__/promptReadyCorpus.test.ts pins every reading of every
// recorded and edge screen; the composer rows decide when deliverChatPrompt
// types a message into a pane, so not one of them may move.

import type { AgentSlug } from '../agentIdentity';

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

export interface PromptReadyRule {
  readonly agents: readonly AgentSlug[];
  readonly reader: PromptReadyReader;
  readonly kind: PromptReadyKind;
  readonly pattern: RegExp;
}

export const PROMPT_READY_RULES = {
  // ── The `<slug>>` prompt line, alone on its row ─────────────────────────
  'aider.line.prompt': { agents: ['aider'], reader: 'line', kind: 'prompt', pattern: /^aider>\s*$/ },
  'codex.line.prompt': { agents: ['codex'], reader: 'line', kind: 'prompt', pattern: /^codex>\s*$/ },
  'gemini.line.prompt': { agents: ['gemini'], reader: 'line', kind: 'prompt', pattern: /^gemini>\s*$/ },
  'opencode.line.prompt': { agents: ['opencode'], reader: 'line', kind: 'prompt', pattern: /^opencode>\s*$/ },
  'copilot.line.prompt': { agents: ['copilot'], reader: 'line', kind: 'prompt', pattern: /^copilot>\s*$/ },

  // ── Claude Code 2.1 composer: the prompt row between two rules ──────────
  /** The prompt row (`❯`, then a space or nothing), read trimmed. */
  'claude.composer.prompt': { agents: ['claude'], reader: 'composer', kind: 'prompt', pattern: /^❯(?:\s|$)/ },
  /** The prompt row as drawn, under a labeled top rule. */
  'claude.composer.promptStart': { agents: ['claude'], reader: 'composer', kind: 'prompt', pattern: /^❯/ },
  /** Nothing typed. A fresh session dims a suggestion into the empty prompt: `❯ Try "…"`. */
  'claude.composer.empty': { agents: ['claude'], reader: 'composer', kind: 'empty', pattern: /^❯(?: Try "[^"]*")?$/ },
  /** Nothing typed, read off the dim-blanked copy: a suggestion reads as empty, typed text never does. */
  'claude.composer.emptyUndimmed': { agents: ['claude'], reader: 'composer', kind: 'empty', pattern: /^❯$/ },
  /** The rule under the prompt row (and over it, unlabeled). */
  'claude.composer.rule': { agents: ['claude'], reader: 'composer', kind: 'rule', pattern: /^─{8,}$/ },
  /** The rule over the prompt row once a session is named (`/rename`): the
   *  name set off by spaces between dash runs (captured 2026-10-11). */
  'claude.composer.labeledRule': { agents: ['claude'], reader: 'composer', kind: 'rule', pattern: /^─{8,} \S(?:.*\S)? ─+$/ },
  /** A draft's continuation row, indented under the `❯`. */
  'claude.composer.continuation': { agents: ['claude'], reader: 'composer', kind: 'continuation', pattern: /^\s{2}/ },

  // ── Codex CLI composer: a `›` row over its footer or shortcut hint ──────
  'codex.composer.prompt': { agents: ['codex'], reader: 'composer', kind: 'prompt', pattern: /^\s*› / },
  /** A bare `›`: the prompt row with nothing on it (or only dim text, read off the dim-blanked copy). */
  'codex.composer.bare': { agents: ['codex'], reader: 'composer', kind: 'empty', pattern: /^\s*›$/ },
  /** The placeholder on an empty prompt row (its words alone prove nothing: a draft can hold them). */
  'codex.composer.placeholder': { agents: ['codex'], reader: 'composer', kind: 'empty', pattern: /^\s*› Ask Codex to do anything\s*$/ },
  /** Codex's model/cwd footer under the composer: `GPT-6.1-Sol low · ~/work`. */
  'codex.composer.footer': { agents: ['codex'], reader: 'composer', kind: 'footer', pattern: /^\s*\S.+ · (?:[A-Za-z]:[\\/]|\/|~)/ },
  /** The shortcut hint Codex draws under its footer: `? for shortcuts` (0.157),
   *  then `← for agents · ? for shortcuts` (0.158; `--no-daemon` drops the
   *  agents part), which a narrow pane cuts (`? for shortcut` beside a
   *  right-aligned `⚠ N warning(s) · f2 to view` badge, `? for shortcu` at 30
   *  columns on 0.163). */
  'codex.composer.shortcutHint': { agents: ['codex'], reader: 'composer', kind: 'hint', pattern: /^\s*(?:← for agents · )?\? for shortcu(?:ts?)?(?:\s+⚠\s*\d+ warnings? · f2 to view)?$/ },
  /** The hint Codex 0.162 draws in place of the shortcut hint while its
   *  transcript is scrolled back and new output arrived: `New activity ·
   *  enter/esc latest`, with ` · ? shortcuts` when the pane is wide enough.
   *  The `enter/` form is drawn only over an empty composer (captured live on
   *  0.162.1 at 40x27, 2026-10-13). */
  'codex.composer.scrolledHint': { agents: ['codex'], reader: 'composer', kind: 'hint', pattern: /^\s*New activity · enter\/esc latest(?: · \? shortcuts?)?(?:\s+⚠\s*\d+ warnings? · f2 to view)?$/ },
  /** The rule Codex 0.177 draws right under its composer's rows (captured on 0.177.3 at 100x30). */
  'codex.composer.closingRule': { agents: ['codex'], reader: 'composer', kind: 'rule', pattern: /^─{8,}$/ },

  // ── Gemini CLI / Qwen Code composer ─────────────────────────────────────
  /** The composer they draw once they take a prompt (live captures; a narrow
   *  pane wraps it, inside a box's borders). */
  'gemini.watch.composer': { agents: ['gemini', 'qwen'], reader: 'watch', kind: 'composer', pattern: /Type\s+your\s+message\s+or\s+@path/ },
} as const satisfies Readonly<Record<string, PromptReadyRule>>;

export type PromptReadyRuleId = keyof typeof PROMPT_READY_RULES;

/** One rule's pattern, by its id. */
export function promptPattern(id: PromptReadyRuleId): RegExp {
  return PROMPT_READY_RULES[id].pattern;
}
