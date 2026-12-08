// Adapted from stablyai/orca@0d01757c8 (src/main/bots/bot-memory-salvage.ts), MIT
//
// ─── A note that reads as the owner deciding ───────────────────────────────
//
// The tidy-up (shared/botMemoryTidy.ts) never merges or removes such a note:
// it is protected like a rule or a note the owner approved on a card. Fixed
// patterns, no model. A false match only costs the tidy-up one note it
// leaves as it is; a miss is still in the bot's removed notes
// (main/factory/botMemoryRemoved.ts) for 30 days.
//
// No name field exists for the owner, so the owner is named by the words
// "owner" and "user" and their Korean forms only.

/** Verbs of deciding, as whole words. */
const VERBS = [
  'pick(?:s|ed)?',
  'decid(?:e|es|ed)',
  'chose|chos(?:e|en)|choos(?:e|es)',
  'prefer(?:s|red)?',
  'approv(?:e|es|ed)',
  "okayed|ok'd",
  'reject(?:s|ed)?',
  'declin(?:e|es|ed)',
  'agree(?:s|d)?',
  'confirm(?:s|ed)?',
  // Not bare "rule": "no owner rule yet" only mentions one.
  'rul(?:es|ed)',
  'want(?:s|ed)?',
  'said|says',
  'told|tells?',
  'ask(?:s|ed)?',
  'sign(?:s|ed)? off',
  'go(?:es)? with|went with',
  'request(?:s|ed)?',
  'select(?:s|ed)?',
  'instruct(?:s|ed)?',
  'requir(?:e|es|ed)',
  'like(?:s|d)?',
  'insist(?:s|ed)?',
];

/** Not inside a word: "co-owner" and "end-user" are not the owner. */
const EDGE = '\\p{L}\\p{N}_-';
const word = (pattern: string): string => `(?<![${EDGE}])(?:${pattern})(?![${EDGE}])`;

// "code owner" is a role, never the owner.
const WHO = `(?<!code )${word('owner|user')}`;
const VERB = word(VERBS.join('|'));
// The words between stay in one clause: no stop, semicolon, comma, colon or
// "|", so "asked the owner, reviewer picked" is the reviewer's.
const GAP = '[^.;,:|\\n]{0,20}?';

const ENGLISH = [
  // "owner picked", "the user decided to".
  new RegExp(`${WHO}${GAP}${VERB}`, 'iu'),
  // "approved by the owner", "go-ahead from the user".
  new RegExp(`(?:${VERB}|${word('go-ahead|ok|sign-off')})\\s+(?:by|from)\\s+(?:the\\s+)?${WHO}`, 'iu'),
  // "per the owner".
  new RegExp(`${word('per')}\\s+(?:the\\s+)?${WHO}`, 'iu'),
  // The owner's words quoted after a colon ("owner: 'CSV first'"). An
  // unquoted "owner:" labels whose thing it is, so it does not count.
  new RegExp(`${WHO}\\s*:\\s*["'\\u2018\\u201c]`, 'iu'),
  // "owner's call", "user's decision".
  new RegExp(`${WHO}['\\u2019]s\\s+(?:call|decision|pick|choice|rule|preference)`, 'iu'),
  // A rule stated, not one merely mentioned.
  /\b(?:owner|user) rule\s*:/i,
];

// Korean: the owner word with its particle, then a deciding word in the same
// clause ("오너가 CSV를 먼저 하기로 결정", "사용자 승인").
const KO_WHO = '(?:오너|사용자|소유자)(?:가|이|는|은|의|께서|님)?';
const KO_VERB = '(?:결정|선택|승인|거절|거부|요청|지시|확정|동의|선호|하기로|말했|원[하해했한함]|정했|정함|골랐|택했|택함|허락)';
const KOREAN = [
  new RegExp(`${KO_WHO}[^.;,:|\\n]{0,20}?${KO_VERB}`, 'u'),
  new RegExp(`${KO_VERB}[^.;,:|\\n]{0,6}?(?:오너|사용자|소유자)`, 'u'),
];

/** Whether a note reads as the owner deciding. Pure. */
export function readsAsOwnerDecision(text: string): boolean {
  return ENGLISH.some((re) => re.test(text)) || KOREAN.some((re) => re.test(text));
}
