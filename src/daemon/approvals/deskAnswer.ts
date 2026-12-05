/**
 * Which option of an agent's permission dialog was picked, when the answer
 * was a key typed into the pane rather than an answer sent through wmux.
 *
 * Nothing here is guessed. The key is what DaemonPTYBridge.noteInput saw, and
 * the option it picked comes from a dialog read the registry already made:
 *
 *   - only when the read's mark is the pane's state at the key: the same PTY
 *     incarnation, the same output bytes, and no other key in between (the
 *     read's key revision is the one just before this key). Then a digit picks
 *     that option of the read, and Enter the option the cursor was on;
 *   - Esc declines the dialog.
 *
 * Anything else (a key glued to other input, a mouse click, a missing option,
 * no read, a read the pane has moved past) picks nothing: the record says it
 * was answered in the pane, with no option.
 *
 * The labels and rule text are agent-authored. They are capped and cleaned
 * like the record's `reason`, are display-only, and are never read back by an
 * answer path.
 */
import type { ApprovalChoiceScope } from './types';
import { boundRecordText, isClaudeFamilyAgent, TERMINAL_PROMPT_SUMMARY_MAX } from './terminalPrompt';

/** A key that answers a dialog: an option digit, Esc, or a bare Enter. */
export type DeskAnswerKey = '1' | '2' | '3' | '4' | '5' | '6' | '7' | '8' | '9' | 'esc' | 'enter';

/** The key that answered, with the pane's state at that key. */
export interface DeskAnswer {
  /** Absent when the input that answered was not one lone recognised key. */
  key?: DeskAnswerKey;
  /** The pane's key revision right after the key (noteInput counts it first). */
  keyRevision: number;
  /** The pane's output bytes at the key: before any output the key caused. */
  bytes: number;
  incarnation: string | null;
}

/** One option row of a dialog read, as the parser gives it. */
export interface DeskDialogOption {
  key: string;
  label: string;
  selected: boolean;
  cut?: true;
}

/** A dialog read the registry made, with the pane's state at that read. */
export interface DeskDialogRead {
  options: readonly DeskDialogOption[];
  mark: { bytes: number; keyInputRevision: number; incarnation: string | null };
}

/** The option a desk key picked, before scope and rule are added. */
export interface DeskPick {
  /** The digit of the option; absent for Esc. */
  key?: string;
  label?: string;
  cut?: true;
  /** Esc: the dialog was declined, whatever its rows say. */
  declined?: true;
}

/**
 * The option `answer` picked on the dialog `read` showed, or null when that
 * cannot be known. See the module comment for the rules.
 */
export function deskPick(answer: DeskAnswer, read: DeskDialogRead | undefined): DeskPick | null {
  const key = answer.key;
  if (!key) return null;
  if (key === 'esc') return { declined: true };
  // The read must be the screen the key landed on: anything printed or typed
  // since may have moved the cursor or put up another dialog.
  if (!read || (read.mark.incarnation ?? '') !== (answer.incarnation ?? '')
    || read.mark.bytes !== answer.bytes || read.mark.keyInputRevision !== answer.keyRevision - 1) return null;
  let option: DeskDialogOption | undefined;
  if (key === 'enter') {
    const selected = read.options.filter((o) => o.selected);
    option = selected.length === 1 ? selected[0] : undefined;
  } else {
    option = read.options.find((o) => o.key === key);
  }
  if (!option) return null;
  return { key: option.key, label: option.label, ...(option.cut ? { cut: true as const } : {}) };
}

/**
 * The label without a trailing key hint, only the measured ones: Claude's
 * "(esc)" and "(shift+tab)", and Codex's one-letter "(y)", "(p)", "(a)" on a
 * Codex label. Any other parentheses belong to the label (a rule's command
 * such as "echo $(pwd)").
 */
function labelText(label: string, agent?: string): string {
  const hint = agent !== undefined && !isClaudeFamilyAgent(agent)
    ? /\s*\((?:esc|shift\+tab|[a-z])\)$/i
    : /\s*\((?:esc|shift\+tab)\)$/i;
  return label.trim().replace(hint, '').trim();
}

/** A label the TUI cut: it ends in an ellipsis, so what follows is unknown. */
function cutLabel(label: string, cut: boolean | undefined): boolean {
  return cut === true || /…$/.test(label);
}

/**
 * The scope of an option, from its label's wording, for the measured shapes
 * only. Unknown wording, or a label cut before its scope words, has none.
 *
 *   once     "Yes", Codex's "Yes, proceed"
 *   rule     Claude's "Yes, and don't ask again for …", "Yes, and always allow access to … from this project"
 *   session  "… during this session" / "… for this session"
 *   mode     "Yes, and switch to accept edits / auto mode", "Yes, and use auto mode"
 *   deny     "No…"
 *
 * Past Yes/No, only Claude's wording is read.
 */
export function optionScope(label: string | undefined, agent: string, cut?: boolean): ApprovalChoiceScope | undefined {
  if (!label) return undefined;
  const text = labelText(label, agent);
  if (/^no\b/i.test(text)) return 'deny';
  if (/^yes$/i.test(text)) return 'once';
  // Only Claude's wording is measured past Yes/No: Codex's "don't ask again"
  // options are not read (saved or held for the session is not measured).
  if (!isClaudeFamilyAgent(agent)) return /^yes, proceed$/i.test(text) ? 'once' : undefined;
  // The rule shapes first: their command can hold any words, "during this
  // session" included.
  if (/^yes, and don[’']t ask again for:? \S/i.test(text)) return cutLabel(label, cut) ? undefined : 'rule';
  if (/^yes, and always allow access to \S/i.test(text)) {
    return !cutLabel(label, cut) && / from this project$/i.test(text) ? 'rule' : undefined;
  }
  if (/^yes, and (switch to (accept edits|auto mode)|use auto mode)\b/i.test(text)) return 'mode';
  // "Yes, allow all edits during this session": the session words end the label.
  if (/^yes, (and )?allow \S.* (during|for) this session$/i.test(text)) return 'session';
  return undefined;
}

/** What a `rule` option says it saves, from its label, when the label is whole. */
export function ruleFromLabel(label: string | undefined, cut?: boolean): string | undefined {
  if (!label || cutLabel(label, cut)) return undefined;
  const text = labelText(label);
  const dontAsk = /^yes, and don[’']t ask again for:?\s+(\S.*)$/i.exec(text);
  if (dontAsk) return boundRecordText(dontAsk[1], TERMINAL_PROMPT_SUMMARY_MAX);
  const access = /^yes, and always allow (access to \S.*) from this project$/i.exec(text);
  return access ? boundRecordText(access[1], TERMINAL_PROMPT_SUMMARY_MAX) : undefined;
}

/** Settings files a saved rule goes to (Claude's `destination`), as opposed to `session`. */
const SAVED_DESTINATIONS: ReadonlySet<string> = new Set(['localSettings', 'projectSettings', 'userSettings']);
/** Rules one suggestion may list and still be shown. */
const SUGGESTION_RULES_MAX = 8;

/**
 * What a PermissionRequest hook's `permission_suggestions` offers for its
 * "don't ask again" option: the rule as `Tool(content)` text, and whether
 * Claude saves it to a settings file or holds it for the session only (an MCP
 * tool's rule, a rule that looks like it holds a secret).
 */
export interface RuleSuggestion {
  rule: string;
  sessionOnly: boolean;
}

/**
 * The rule a PermissionRequest hook's `permission_suggestions` offers: only
 * when exactly one entry is an `addRules` allow, for a settings file or the
 * session, with well-formed rules. Anything else is no rule. Read-only;
 * capped and cleaned like `reason`. Shape read from Claude Code 2.1.337's
 * bundle (`{type:'addRules', rules:[{toolName, ruleContent}], behavior, destination}`).
 */
export function ruleFromSuggestions(raw: unknown): RuleSuggestion | undefined {
  if (!Array.isArray(raw)) return undefined;
  const adds = raw.filter((s): s is Record<string, unknown> =>
    !!s && typeof s === 'object' && !Array.isArray(s) && (s as Record<string, unknown>)['type'] === 'addRules');
  if (adds.length !== 1) return undefined;
  const entry = adds[0]!;
  const destination = entry['destination'];
  if (entry['behavior'] !== 'allow' || typeof destination !== 'string') return undefined;
  if (!SAVED_DESTINATIONS.has(destination) && destination !== 'session') return undefined;
  const rules = entry['rules'];
  if (!Array.isArray(rules) || rules.length === 0 || rules.length > SUGGESTION_RULES_MAX) return undefined;
  const texts: string[] = [];
  for (const rule of rules) {
    if (!rule || typeof rule !== 'object' || Array.isArray(rule)) return undefined;
    const toolName = (rule as Record<string, unknown>)['toolName'];
    const content = (rule as Record<string, unknown>)['ruleContent'];
    if (typeof toolName !== 'string' || !toolName) return undefined;
    if (content !== undefined && typeof content !== 'string') return undefined;
    texts.push(content ? `${toolName}(${content})` : toolName);
  }
  const rule = boundRecordText(texts.join(', '), TERMINAL_PROMPT_SUMMARY_MAX);
  return rule ? { rule, sessionOnly: destination === 'session' } : undefined;
}
