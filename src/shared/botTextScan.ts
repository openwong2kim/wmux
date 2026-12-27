// Adapted from stablyai/orca@0d01757c8 (src/shared/bots/bot-text-scan.ts), MIT
//
// ─── A scan of text a bot file carries (shared/botPackage.ts) ──────────────
//
// What a bot file holds becomes a bot's job and its skills, so its text is
// looked over before the owner adds it and before it is written out:
//   secret          a key-shaped value (shared/secretGuard.ts): refuses
//   pipe-to-shell   a download piped (or substituted) into a shell
//   sudo            sudo where a command starts
//   sends-file      curl sending a local file
//   hidden-unicode  a control, bidi or invisible character
// Only `secret` refuses; the others are warnings shown with their line. No
// flag never means the text is safe: this does not detect instructions
// written in plain words, which the owner reads in the preview.

import { secretValueKind } from './secretGuard';

export type BotTextFlagKind = 'secret' | 'pipe-to-shell' | 'sudo' | 'sends-file' | 'hidden-unicode';

export interface BotTextFlag {
  kind: BotTextFlagKind;
  /** 1-based. */
  line: number;
}

const FETCH_TOOLS = new Set(['curl', 'wget']);
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'pwsh', 'powershell', 'python', 'python3', 'node', 'perl', 'ruby']);
const COMMAND_SEPARATORS = new Set(['|', '||', '&&', ';']);
// `bash <(curl …)` and `sh -c "$(curl …)"` run a download as surely as a pipe does.
const FETCH_SUBSTITUTION = /(?:<\(|\$\()\s*(?:curl|wget)\b/i;
const DATA_OPTION = /^(?:-d|--data(?:-binary|-raw|-urlencode|-ascii)?|--json)$/;
const FORM_OPTION = /^(?:-F|--form)$/;
const UPLOAD_OPTION = /^(?:-T|--upload-file)$/;

// The one list of characters bot text may not carry: C0 and C1 controls with
// DEL, line and paragraph separators, bidi marks and overrides, and what shows
// nothing (Unicode's default ignorables, annotation marks, the blank braille
// cell). Escaped, since they are invisible.
const HIDDEN = '[\\p{Default_Ignorable_Code_Point}\\u0000-\\u001f\\u007f-\\u009f\\u2028-\\u202e\\u2800\\ufff9-\\ufffb\\u{1d173}-\\u{1d17a}]';
// Where writing needs one of them: an emoji's style, keycap and joiner, the
// three subdivision flags, a joiner after a letter of a joined script, a
// direction mark near right-to-left text, a break beside scripts without
// spaces, and the variants of Mongolian letters and Han characters.
const scx = (names: string): string => `[${names.split(' ').map((n) => `\\p{Script_Extensions=${n}}`).join('')}]`;
const JOINED = scx('Arabic Syriac Nko Devanagari Bengali Gurmukhi Gujarati Oriya Tamil Telugu Kannada Malayalam Sinhala Khmer Myanmar');
const UNSPACED = scx('Khmer Thai Lao Myanmar');
const RTL = scx('Arabic Hebrew Syriac Thaana Nko Adlam');
const BETWEEN = '[^\\p{Default_Ignorable_Code_Point}\\n]{0,8}';
const NEEDED = [
  '(?<=\\p{Extended_Pictographic})[\\ufe0e\\ufe0f]',
  '(?<=[0-9#*])\\ufe0f(?=\\u20e3)',
  '(?<=\\p{Extended_Pictographic}(?:\\ufe0f|\\p{Emoji_Modifier})?)\\u200d(?=\\p{Extended_Pictographic})',
  '(?<=\\u{1f3f4})\\u{e0067}\\u{e0062}(?:\\u{e0065}\\u{e006e}\\u{e0067}|\\u{e0073}\\u{e0063}\\u{e0074}|\\u{e0077}\\u{e006c}\\u{e0073})\\u{e007f}',
  `(?<=${JOINED})[\\u200c\\u200d]`,
  `(?<=${RTL}${BETWEEN})[\\u061c\\u200e\\u200f]|[\\u061c\\u200e\\u200f](?=${BETWEEN}${RTL})`,
  `(?<=${UNSPACED})\\u200b|\\u200b(?=${UNSPACED})`,
  '(?<=\\p{Script=Mongolian})[\\u180b-\\u180d\\u180f]',
  '(?<=(?=\\p{L})\\p{Script=Mongolian})\\u180e',
  '(?<=\\p{Script=Han})(?:[\\ufe00-\\ufe02]|[\\u{e0100}-\\u{e01ef}])',
].join('|');
const NEEDED_OR_HIDDEN = new RegExp(`(${NEEDED})|${HIDDEN}`, 'gu');

/** The line's words, with pipes, && and ; as words of their own and quotes stripped. */
function commandWords(line: string): string[] {
  return line
    .replace(/\|\|?|&&|;/g, ' $& ')
    .split(/\s+/)
    .map((word) => word.replace(/^["'`(]+|["'`),.:]+$/g, ''))
    .filter(Boolean);
}

const commandName = (word: string): string => (word.split('/').at(-1) ?? word).toLowerCase();

function pipesToShell(words: readonly string[], line: string): boolean {
  if (FETCH_SUBSTITUTION.test(line)) return true;
  let fetched = false;
  for (let i = 0; i < words.length; i++) {
    const name = commandName(words[i]);
    if (FETCH_TOOLS.has(name)) fetched = true;
    else if (fetched && words[i] === '|') {
      let next = i + 1;
      while (next < words.length && commandName(words[next]) === 'sudo') next++;
      if (next < words.length && SHELLS.has(commandName(words[next]))) return true;
    }
  }
  return false;
}

/** `sudo` where a command starts: first on the line, or after a pipe, && or ;. */
function runsSudo(words: readonly string[]): boolean {
  return words.some((word, i) => commandName(word) === 'sudo' && i + 1 < words.length && (i === 0 || COMMAND_SEPARATORS.has(words[i - 1]) || words[i - 1] === '$'));
}

/** curl sending a local file: `-d @file`, `--json @file`, `-F field=@file` or `-T file`. */
function sendsFile(words: readonly string[]): boolean {
  let curl = false;
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (commandName(word) === 'curl') { curl = true; continue; }
    if (!curl) continue;
    if (COMMAND_SEPARATORS.has(word)) { curl = false; continue; }
    const equals = word.startsWith('--') ? word.indexOf('=') : -1;
    const option = equals === -1 ? word : word.slice(0, equals);
    const value = equals === -1 ? (words[i + 1] ?? '') : word.slice(equals + 1);
    if (UPLOAD_OPTION.test(option) || (DATA_OPTION.test(option) && value.startsWith('@')) || (FORM_OPTION.test(option) && /^[^=]*=[@<]/.test(value)) || /^-d@|^-F[^=]*=[@<]/.test(word)) return true;
  }
  return false;
}

/** Whether text holds a character bot text may not carry (a body line may
 *  hold tabs and a CRLF's CR). Pure. */
export function hasHiddenText(value: string): boolean {
  for (const m of value.matchAll(NEEDED_OR_HIDDEN)) if (m[1] === undefined && !'\t\r\n'.includes(m[0])) return true;
  return false;
}

/** The text with each such character replaced by a space (newlines and
 *  tabs kept; a soft hyphen, which stands inside a word, taken out). Pure. */
export function withoutHiddenText(value: string): string {
  return value.replace(NEEDED_OR_HIDDEN, (c, needed: string | undefined) => (needed !== undefined || c === '\n' || c === '\t' ? c : c === '\u00ad' ? '' : ' '));
}

/** The text with each such character written out, as [U+200B]. Pure. */
export function hiddenWrittenOut(value: string): string {
  return value.replace(NEEDED_OR_HIDDEN, (c, needed: string | undefined) => (needed !== undefined || c === '\n' || c === '\t' ? c : `[U+${(c.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}]`));
}

const WARNINGS: Array<[BotTextFlagKind, (words: readonly string[], line: string) => boolean]> = [
  ['pipe-to-shell', pipesToShell],
  ['sudo', runsSudo],
  ['sends-file', sendsFile],
  ['hidden-unicode', (_w, line) => hasHiddenText(line)],
];

/** Every flag on the text, at most one of each kind per line, in line
 *  order. Pure. */
export function scanBotText(text: string): BotTextFlag[] {
  const flags: BotTextFlag[] = [];
  text.split('\n').forEach((raw, i) => {
    const line = i + 1;
    if (secretValueKind(raw) !== null) flags.push({ kind: 'secret', line });
    const words = commandWords(raw);
    for (const [kind, detect] of WARNINGS) if (detect(words, raw)) flags.push({ kind, line });
  });
  return flags;
}
