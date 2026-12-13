// The folder-trust prompt patterns every reader matches against screen text,
// in one table (#1904, screen detection as data). Pure and dependency-free:
// main, the daemon and the renderer all bundle it.
//
// A row is data, not logic: which agent asks, which reader matches it, what
// part of the dialog it is, and the pattern. What a reader does with a match
// stays in the reader; behaviour keys off `kind`, never a display string.
// Built-in rules are a TS literal so each keeps the comment with its capture;
// there are no user-editable rules (a slow pattern could stall the event
// loop, and a forged awaiting_input could drive auto-answers).
//
// Patterns are kept byte for byte as each reader had them, including the
// small differences between readers (a box border tolerated between words,
// a row anchored or not): __tests__/trustPromptCorpus.test.ts pins every
// reading of every recorded screen.

import type { AgentSlug } from '../agentIdentity';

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

export interface TrustPromptRule {
  readonly agents: readonly AgentSlug[];
  readonly reader: TrustPromptReader;
  readonly kind: TrustPromptKind;
  readonly pattern: RegExp;
}

export const TRUST_PROMPT_RULES = {
  // ── Claude Code ─────────────────────────────────────────────────────────
  // 2.1.310 live capture (main/pty/__tests__/fixtures/
  // claude-code-2.1.310-trust-120x40.json): the question, then the key footer.
  'claude.ready.question': { agents: ['claude'], reader: 'ready', kind: 'question', pattern: /Is\s*this\s*a\s*project\s*you\s*created\s*or\s*one\s*you\s*trust\?/ },
  'claude.ready.end': { agents: ['claude'], reader: 'ready', kind: 'end', pattern: /Enter\s*to\s*confirm\s*·\s*Esc\s*to\s*cancel/ },
  // Unnumbered Yes/No choices, `No, exit` first; a narrow pane wraps the question.
  'claude.screen.question': { agents: ['claude'], reader: 'screen', kind: 'question', pattern: /^Quick safety check:/ },
  'claude.screen.footer': { agents: ['claude'], reader: 'screen', kind: 'footer', pattern: /^Enter to confirm · Esc to cancel$/ },
  /** The trust dialog's opening question (Claude Code 2.1.x). */
  'claude.headline': { agents: ['claude'], reader: 'headline', kind: 'headline', pattern: /is this a project you created or one you trust/i },

  // ── Codex CLI ───────────────────────────────────────────────────────────
  // 0.162.1 live capture (codex-0.162.1-trust-120x40.json): alternate screen,
  // CUP only, so it is read off the grid.
  'codex.ready.question': { agents: ['codex'], reader: 'ready', kind: 'question', pattern: /Trust\s*this\s*folder\?\s*Codex\s*can/ },
  'codex.ready.end': { agents: ['codex'], reader: 'ready', kind: 'end', pattern: /enter\s*continue\s*·\s*esc\s*back/ },
  // Startup trust prompt. The line goes on with explanatory text after the
  // question mark, so only the start is anchored.
  'codex.line.contents': { agents: ['codex'], reader: 'line', kind: 'question', pattern: /^\s*Do you trust the contents of this directory\?/ },
  // codex-cli 0.157's wording ("Trust this folder?" on its own row); 0.162.1
  // goes on with the explanation on the same row, and a narrow pane may wrap
  // after `Codex`. Only that sentence: Kimi Code CLI asks the bare question too.
  'codex.line.folder': { agents: ['codex'], reader: 'line', kind: 'question', pattern: /^\s*Trust\s*this\s*folder\?(?:\s*Codex(?:\s*can|\s*$)|\s*$)/ },
  'codex.chrome.contents': { agents: ['codex'], reader: 'chrome', kind: 'question', pattern: /^Do\s*you\s*trust\s*the\s*contents\s*of\s*this\s*directory\?/ },
  // 0.162.1 explains on the same row; the bare question is also Kimi's.
  'codex.chrome.folder': { agents: ['codex'], reader: 'chrome', kind: 'question', pattern: /^Trust\s*this\s*folder\?(?:\s*Codex(?:\s*can|$)|$)/ },
  // The question row's fixed start; its wrap changes with the width.
  'codex.screen.question': { agents: ['codex'], reader: 'screen', kind: 'question', pattern: /^Trust this folder\?(?:$| Codex\b)/ },
  'codex.screen.footer': { agents: ['codex'], reader: 'screen', kind: 'footer', pattern: /^enter continue · esc back$/ },
  /** Codex's folder-trust screen (wording differs across releases; agy asks
   *  about the contents of a project). Gemini CLI 0.35.3/0.65.0 and Qwen Code
   *  0.26.1 ask the same "files in this folder" / "this folder?" (measured). */
  'codex.headline': { agents: ['codex', 'agy', 'gemini', 'qwen'], reader: 'headline', kind: 'headline', pattern: /do you trust the (?:contents of this (?:directory|project)|files in this folder)|trust this folder\?/i },

  // ── Qwen Code ───────────────────────────────────────────────────────────
  // The folder-trust question, then its last choice ("3. Don't trust (esc)",
  // cut with "…" in a narrow pane); a narrow box puts its border between words.
  'qwen.ready.question': { agents: ['qwen'], reader: 'ready', kind: 'question', pattern: /Do[\s│]*you[\s│]*trust[\s│]*this[\s│]*folder\?/ },
  'qwen.ready.end': { agents: ['qwen'], reader: 'ready', kind: 'end', pattern: /3\.[\s│]*Don/ },

  // ── Gemini CLI ──────────────────────────────────────────────────────────
  // Live capture, 0.35.3 and 0.65.0: drawn at startup in a boxed frame.
  'gemini.ready.question': { agents: ['gemini'], reader: 'ready', kind: 'question', pattern: /Do[\s│]*you[\s│]*trust[\s│]*the[\s│]*files[\s│]*in[\s│]*this[\s│]*folder\?/ },
  'gemini.ready.end': { agents: ['gemini'], reader: 'ready', kind: 'end', pattern: /3\.[\s│]*Don/ },

  // ── Antigravity CLI (agy) ───────────────────────────────────────────────
  'agy.line.question': { agents: ['agy'], reader: 'line', kind: 'question', pattern: /^\s*Do\s*you\s*trust\s*the\s*contents\s*of\s*this\s*project\?/ },
  'agy.screen.question': { agents: ['agy'], reader: 'screen', kind: 'question', pattern: /^Do\s+you\s+trust\s+the\s+contents\s+of\s+this\s+project\?$/ },
  'agy.screen.footer': { agents: ['agy'], reader: 'screen', kind: 'footer', pattern: /^(?:↑\/↓|↑↓)\s+Navigate\s*[·•]\s*enter\s+Confirm$/i },

  // ── Pi ──────────────────────────────────────────────────────────────────
  // Pi 1.4.0 project-trust selector (live capture): the question, then the key
  // footer that is the selector's last row (a narrow pane wraps `cancel`).
  'pi.ready.question': { agents: ['pi'], reader: 'ready', kind: 'question', pattern: /Trust\s*project\s*folder\?/ },
  'pi.ready.end': { agents: ['pi'], reader: 'ready', kind: 'end', pattern: /escape\/ctrl\+c\s*cancel/ },
  'pi.screen.question': { agents: ['pi'], reader: 'screen', kind: 'question', pattern: /^Trust project folder\?$/ },
  'pi.screen.footer': { agents: ['pi'], reader: 'screen', kind: 'footer', pattern: /^↑↓ navigate\s+enter select\s+escape\/ctrl\+c cancel$/ },
} as const satisfies Readonly<Record<string, TrustPromptRule>>;

export type TrustPromptRuleId = keyof typeof TRUST_PROMPT_RULES;

/** One rule's pattern, by its id. */
export function trustPattern(id: TrustPromptRuleId): RegExp {
  return TRUST_PROMPT_RULES[id].pattern;
}
