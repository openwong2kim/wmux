// Shared facts about the agent's OWN terminal dialog — the permission prompt
// Claude Code draws itself ("Do you want to proceed?"), as opposed to the
// AskUserQuestion select wmux can answer.
//
// Two consumers read these: the approval registry, which records such a
// dialog as a `terminal_prompt` (answerable from a capable phone only under the
// fences in ApprovalRegistry.resolveTerminalPrompt), and the daemon's
// awaiting-state screen verifier, which releases a pane once the dialog has
// gone from its screen.

import { agentRow } from '../../shared/agentIdentity';

/**
 * The agents whose dialog shape the screen predicates and the
 * `terminal_prompt` record are built for: the rows declaring
 * `dialogs: 'claude'` (src/shared/agentIdentity.ts). Codex and OpenCode draw
 * different dialogs and are out of scope until their shapes are captured from
 * a live TUI.
 */
export function isClaudeFamilyAgent(slug: string | null | undefined): boolean {
  return agentRow(slug)?.dialogs === 'claude';
}

/**
 * After the screen verifier releases a pane, no new `terminal_prompt` record
 * (and so no push) is minted for that pane for this long. A dialog the detector
 * keeps finding and the verifier keeps clearing would otherwise loop a card
 * and a push per cycle.
 */
export const TERMINAL_PROMPT_COOLDOWN_MS = 30_000;

/** Longest `summary` a record carries — the same cap as a gate's input summary. */
export const TERMINAL_PROMPT_SUMMARY_MAX = 200;

/** Longest `toolName` a record carries. Tool names are short identifiers. */
export const TERMINAL_PROMPT_TOOL_NAME_MAX = 64;

/**
 * Bound and clean an untrusted string for a record: control characters
 * stripped, trimmed, capped with an ellipsis. Returns undefined for nothing
 * usable. The same shape `summarizeToolInput` applies to a gate's summary.
 */
export function boundRecordText(raw: unknown, max: number): string | undefined {
  if (typeof raw !== 'string') return undefined;
  // eslint-disable-next-line no-control-regex -- stripping them is the point
  const clean = raw.replace(/[\x00-\x1f\x7f]/g, '').trim();
  if (!clean) return undefined;
  return clean.length > max ? clean.slice(0, max) + '…' : clean;
}

/**
 * Longest text of a native request a device is sent, in characters and in
 * lines: about as tall as each other on a phone.
 */
export const NATIVE_TEXT_MAX = 4_000;
export const NATIVE_TEXT_MAX_LINES = 100;

/**
 * What plain text cannot show as it is: control characters other than a line
 * break and a tab, the other line separators, and characters that reorder the
 * text or have no width.
 */
// eslint-disable-next-line no-control-regex, no-misleading-character-class -- matching them is the point
const UNSHOWN = /[\x00-\x08\x0b-\x1f\x7f-\x9f\p{Zl}\p{Zp}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
/** One of them where text needs it: an emoji's own style and joiners, or a joiner between letters of a script that joins them. */
const NEEDED_JOINER = new RegExp([
  String.raw`(?<=\p{Extended_Pictographic})[\ufe0e\ufe0f]|(?<=[0-9#*])\ufe0f(?=\u20e3)`,
  String.raw`(?<=[\p{Extended_Pictographic}\ufe0f\u{1f3fb}-\u{1f3ff}])\u200d(?=\p{Extended_Pictographic})`,
  ...['Arabic', 'Syriac', 'Devanagari', 'Bengali', 'Gurmukhi', 'Gujarati', 'Oriya', 'Tamil', 'Telugu', 'Kannada', 'Malayalam', 'Sinhala', 'Khmer', 'Myanmar']
    .map((script) => String.raw`(?<=\p{Script=${script}})[\u200c\u200d](?=\p{Script=${script}})`),
].join('|'), 'gu');

/**
 * A native request's text as a device is sent it: line breaks and tabs kept,
 * every character it could not show written as `[U+202E]`, and a cut marked.
 * `whole`: nothing was cut or written differently.
 */
export function nativeText(raw: string): { text: string; whole: boolean } {
  // No more than can be kept, and what decides its last character.
  const head = raw.slice(0, NATIVE_TEXT_MAX + 2);
  const needed = new Set([...head.matchAll(NEEDED_JOINER)].map((match) => match.index));
  const shown = head.replace(UNSHOWN, (char, at: number) => (needed.has(at) ? char
    : `[U+${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}]`));
  let text = shown.split('\n', NATIVE_TEXT_MAX_LINES).join('\n');
  // Never half of a character.
  if (text.length > NATIVE_TEXT_MAX) text = text.slice(0, NATIVE_TEXT_MAX).replace(/[\ud800-\udbff]$/, '');
  if (text !== shown || head !== raw) text += '…';
  return { text, whole: text === raw && raw.trim() !== '' };
}
