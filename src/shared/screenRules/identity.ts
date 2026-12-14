// The identity/banner patterns the detector opens an agent's gate on and its
// chrome checks match, in one table (#1904, screen detection as data). Pure
// and dependency-free: main, the daemon and the renderer all bundle it.
//
// A row is data, not logic: which agent draws it, which reader matches it,
// what part of the screen it is, and the pattern. The gates' logic stays in
// AgentDetector: checkGates (the Claude and Kiro compound gates, the Grok,
// Kiro, Claude and Codex special cases, which agent may take a pane another
// owns), every chrome check's boolean composition, and the cross-agent helpers
// (CHROME_NOISE_RE, SOURCE_LINE_RE, visibleChrome, the box-drawing checks,
// Grok's stateful `g` scan). Built-in rules are a TS literal; there are no
// user-editable rules.
//
// Patterns are kept byte for byte as AgentDetector had them.
// main/pty/__tests__/gateCorpus.test.ts pins every reading of every recorded
// and synthetic feed, takeover pairs included. The native prefilter's hint
// strings (GATE_HINTS, the profile hints, HINT_FINALS) are not derived from
// this table and do not change with it.
/* eslint-disable no-control-regex */

import type { AgentSlug } from '../agentIdentity';

/** Which reader a rule feeds. */
export type IdentityReader =
  /** An AGENT_PATTERNS gate (or a compound gate's piece) in checkGates. */
  | 'gate'
  /** A line-level chrome check behind a gate. */
  | 'chrome';

/** What part of the screen a rule matches. */
export type IdentityKind = 'banner' | 'prompt' | 'title' | 'footer' | 'hint';

export interface IdentityRule {
  readonly agents: readonly AgentSlug[];
  readonly reader: IdentityReader;
  readonly kind: IdentityKind;
  readonly pattern: RegExp;
}

export const IDENTITY_RULES = {
  'claude.gate.banner': { agents: ['claude'], reader: 'gate', kind: 'banner', pattern: /(?<!Open)(?<!Open\s)Claude\s*Code|claude-code/ },
  'claude.gate.prompt': { agents: ['claude'], reader: 'gate', kind: 'prompt', pattern: /bypass\s*permissions\s*on|shift\+tab\s*to\s*cycle|⏸\s*manual\s*mode\s*on/ },
  'openclaude.gate.banner': { agents: ['openclaude'], reader: 'gate', kind: 'banner', pattern: /Open\s*Claude|openclaude|╭.*OpenClaude/ },
  'aider.gate.banner': { agents: ['aider'], reader: 'gate', kind: 'banner', pattern: /aider v/i },
  'codex.gate.banner': { agents: ['codex'], reader: 'gate', kind: 'banner', pattern: /OpenAI\s*Codex|Do you trust the contents of this directory|Trust\s*this\s*folder\?/ },
  'qwen.gate.banner': { agents: ['qwen'], reader: 'gate', kind: 'banner', pattern: /Qwen\s*Code\s*\(v\d|Qwen - / },
  'gemini.gate.banner': { agents: ['gemini'], reader: 'gate', kind: 'banner', pattern: /Type\s*your\s*message\s*or|gemini-\d|Gemini CLI update/ },
  'agy.gate.banner': { agents: ['agy'], reader: 'gate', kind: 'banner', pattern: /Antigravity\s*CLI/ },
  'kiro.gate.banner': { agents: ['kiro'], reader: 'gate', kind: 'banner', pattern: /^(?:Kiro\s*CLI(?:\s+v?\d[\w.-]*)?|Trust\s*All\s*Tools\s*active,\s*confirmations\s*are\s*off(?:\s*·.*)?)$/i },
  'kiro.gate.prompt': { agents: ['kiro'], reader: 'gate', kind: 'prompt', pattern: /^[▸>❯]?\s*ask\s*a\s*question\s*or\s*describe\s*a\s*task\s*↵?\s*$/i },
  'opencode.gate.banner': { agents: ['opencode'], reader: 'gate', kind: 'title', pattern: /OpenCode|OC \|/ },
  'pi.gate.banner': { agents: ['pi'], reader: 'gate', kind: 'title', pattern: /π - / },
  'copilot.gate.banner': { agents: ['copilot'], reader: 'gate', kind: 'banner', pattern: /GitHub\s*Copilot/ },
  'grok.gate.banner': { agents: ['grok'], reader: 'gate', kind: 'banner', pattern: /Grok\s+\d+(?:\.\d+)?\s+is here|Help improve Grok|Select ['']Grok|Grok\s+\d+(?:\.\d+)?\s+\([^)]+\)\s*·\s*always-approve/ },
  'claude.chrome.title': { agents: ['claude'], reader: 'chrome', kind: 'title', pattern: /\x1b\]0;[^\x07]*(?<!Open)(?<!Open\s)Claude/ },
  'claude.chrome.banner': { agents: ['claude'], reader: 'chrome', kind: 'banner', pattern: /^Claude\s*Code\b/i },
  'claude.chrome.splash': { agents: ['claude'], reader: 'chrome', kind: 'banner', pattern: /[\u2580-\u259f]+ClaudeCodev\d+\.\d+/ },
  'codex.chrome.banner': { agents: ['codex'], reader: 'chrome', kind: 'banner', pattern: /^>_\s*OpenAI\s*Codex\b/ },
  'qwen.chrome.title': { agents: ['qwen'], reader: 'chrome', kind: 'title', pattern: /\x1b\][02];(?:\S{1,3} )?Qwen - [^\x07\x1b\r\n]{1,160}? {2,}(?:\x07|\x1b\\)/ },
  'qwen.chrome.banner': { agents: ['qwen'], reader: 'chrome', kind: 'banner', pattern: /^>_\s*Qwen\s*Code\s*\(v\d+\.\d+\.\d+[\w.+-]*\)$/ },
  'gemini.chrome.composer': { agents: ['gemini'], reader: 'chrome', kind: 'prompt', pattern: /^[>!*]?\s*Type\s*your\s*message\s*or\s*(?:@path\/to\/file|(?:hold\s*)?space\s*to\s*talk)/ },
  'gemini.chrome.update': { agents: ['gemini'], reader: 'chrome', kind: 'banner', pattern: /^Gemini CLI update available/ },
  'gemini.chrome.footer': { agents: ['gemini'], reader: 'chrome', kind: 'footer', pattern: /\S(?: {2,}| · )gemini-\d[\w.-]*(?: +·)? +(?:\d+%(?: +used)?|\(\d+% *context *left\))$/i },
  'aider.chrome.banner': { agents: ['aider'], reader: 'chrome', kind: 'banner', pattern: /^aider v\d+\.\d+\.\d+(?:[\w.+-]*)?$/i },
  'agy.chrome.banner': { agents: ['agy'], reader: 'chrome', kind: 'banner', pattern: /^Antigravity\s*CLI\s+\d+\.\d+\.\d+(?:[\w.+-]*)?$/ },
  'agy.chrome.welcome': { agents: ['agy'], reader: 'chrome', kind: 'banner', pattern: /^Welcome\s+to\s+the\s+Antigravity\s*CLI\.(?:\s+You\s+are\s+currently\s+not\s+signed\s+in\.)?$/ },
  'opencode.chrome.title': { agents: ['opencode'], reader: 'chrome', kind: 'title', pattern: /\x1b\][02];(?:OpenCode|OC \| [^\x07\x1b\r\n]{1,160})(?:\x07|\x1b\\)/ },
  'pi.chrome.title': { agents: ['pi'], reader: 'chrome', kind: 'title', pattern: /\x1b\][02];π - [^\x07\x1b\r\n]*(?:\x07|\x1b\\)/ },
  'copilot.chrome.welcome': { agents: ['copilot'], reader: 'chrome', kind: 'banner', pattern: /^Welcome\s+to\s+GitHub\s+Copilot\s+(?:in\s+the\s+)?CLI!?$/ },
  'grok.chrome.prefilter': { agents: ['grok'], reader: 'chrome', kind: 'hint', pattern: /grok/i },
  'grok.chrome.release': { agents: ['grok'], reader: 'chrome', kind: 'banner', pattern: /^Grok\s+\d+(?:\.\d+)?\s+is here/i },
  'grok.chrome.improve': { agents: ['grok'], reader: 'chrome', kind: 'banner', pattern: /Help improve Grok/i },
  'grok.chrome.optIn': { agents: ['grok'], reader: 'chrome', kind: 'banner', pattern: /\[Opt\s+(?:out|in)\]/i },
  'grok.chrome.select': { agents: ['grok'], reader: 'chrome', kind: 'banner', pattern: /Select ['\u2018\u2019]Grok/i },
  'grok.chrome.model': { agents: ['grok'], reader: 'chrome', kind: 'footer', pattern: /Grok\s+\d+(?:\.\d+)?\s+\([^)]+\)/i },
  'grok.chrome.approve': { agents: ['grok'], reader: 'chrome', kind: 'footer', pattern: /always-approve/i },
} as const satisfies Readonly<Record<string, IdentityRule>>;

export type IdentityRuleId = keyof typeof IDENTITY_RULES;

/** One rule's pattern, by its id. */
export function identityPattern(id: IdentityRuleId): RegExp {
  return IDENTITY_RULES[id].pattern;
}
