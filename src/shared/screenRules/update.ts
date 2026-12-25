// Replacing screen rules in a running app (#1904): what an update may hold,
// and putting it in force. Pure; signedUpdate.ts decides whose updates count.
//
// An update names whole rules by `<table>/<id>` and gives each a new pattern;
// every rule it does not name stays as bundled. It is taken whole or not at
// all, and with none in force the readers have the bundled rules.
//
// Not every rule can be updated (updatable). One that takes part in when wmux
// types into a pane or presses a key is changed only by a release. So is one a
// new pattern alone would not repair, because code beside it looks for fixed
// words or a locked rule reads the same dialog: such an update would be taken
// and do nothing.
//
// An update adds wording and never takes any away: people run old versions of
// an agent too, so each new pattern must still match the rows in samples.json.
import { patternProblem } from './patternCost';
import { APPROVAL_RULES } from './approval';
import { IDENTITY_RULES } from './identity';
import { PROMPT_READY_RULES } from './promptReady';
import samples from './samples.json';
import { SPINNER_RULES } from './spinner';
import { SCREEN_RULES_FILE, type ScreenRule, type ScreenRuleData, type ScreenRuleTable } from './table';
import { TRUST_PROMPT_RULES } from './trustPrompt';

export interface ScreenRuleUpdate {
  pattern: string;
  flags?: string;
  /** Rows the new pattern must match, as the agent draws them: at least one. */
  match: string[];
  /** Rows it must not match. */
  skip?: string[];
}

export interface ScreenRulesUpdate {
  schema: 1;
  /** Higher than the bundled file's, or the update is older than the app and does nothing. */
  revision: number;
  rules: Record<string, ScreenRuleUpdate>;
}

/** Most rules in one update, and most example rows in one rule. */
const RULES_MAX = 64;
const ROWS_MAX = 16;
const ROW_MAX = 1024;

const TABLES: Record<ScreenRuleTable, Readonly<Record<string, ScreenRule>>> = {
  approval: APPROVAL_RULES,
  identity: IDENTITY_RULES,
  promptReady: PROMPT_READY_RULES,
  spinner: SPINNER_RULES,
  trustPrompt: TRUST_PROMPT_RULES,
};

/** The readers whose rules an update may replace, by table. */
const UPDATABLE_READERS: Record<ScreenRuleTable, readonly string[]> = {
  approval: ['line'],
  identity: ['gate', 'chrome'],
  // `line` too: its match reads as `waiting`, on which a queued prompt is typed (daemon/sessionPromptDelivery).
  promptReady: [],
  // Not `gate`: Stop and Rewind read it before they press Esc (daemon/transcript: chatScreenGate, interruptChatTurn, openClaudeRewind).
  spinner: ['line', 'wait'],
  // Not `ready`: it only asks for a read of the screen, which goes by the `screen` rules and the detector's own hint words.
  trustPrompt: ['line', 'chrome'],
};
/** On a pane Claude owns the detector reads these questions with words of its own (scanDialog), not with the rule. */
const SCANNED_QUESTIONS = new Set(['approval/claude.line.proceed', 'approval/claude.line.editQuestion', 'approval/claude.line.editVerb']);
/** Per updatable rule, rows its agent draws (recorded where a capture has one), in the form its reader gets them. */
export const SCREEN_RULE_SAMPLES: Readonly<Record<string, readonly string[]>> = samples;
const ALL_SAMPLES: readonly string[] = Object.values(samples).flat();
/** checkGates looks for these agents' fixed words before their patterns. */
const FIXED_WORD_GATES = new Set(['claude', 'kiro', 'grok']);

/** Rows any shell or program prints: a rule that matches one would claim every pane. */
const PLAIN_ROWS = [
  ' ', '$', '$ ', '> ', '❯ ', '~/work main $ ls -la', 'PS C:\\Users\\me> dir', 'C:\\Users\\me>', 'hello world', 'Done.', 'Error: not found',
  'npm run dev', '  VITE v7.0.0  ready in 312 ms', '-rw-r--r-- 1 me staff 1024 Dec 25 12:00 notes.txt', '100% [====================] 12.3 MB/s',
  'const answer = 42; // see README.md', '│ name │ value │', '────────────────', '| --- | --- |', 'Do you want to continue? [Y/n]',
];

function find(key: string): { table: ScreenRuleTable; id: string; rule: ScreenRule } | null {
  const at = key.indexOf('/');
  const table = key.slice(0, at) as ScreenRuleTable;
  const id = key.slice(at + 1);
  if (at < 0 || !Object.hasOwn(TABLES, table) || !Object.hasOwn(TABLES[table], id)) return null;
  return { table, id, rule: TABLES[table][id] };
}

/** The rule's pattern as this release has it, whatever is in force. */
function bundledPattern(key: string): RegExp {
  const at = key.indexOf('/');
  const { pattern, flags } = (SCREEN_RULES_FILE.tables[key.slice(0, at) as ScreenRuleTable] as Record<string, ScreenRuleData>)[key.slice(at + 1)];
  return new RegExp(pattern, flags);
}

/** Whether an update may replace the rule. */
export function updatable(key: string): boolean {
  const found = find(key);
  if (!found) return false;
  const { table, id, rule } = found;
  return UPDATABLE_READERS[table].includes(rule.reader) && !SCANNED_QUESTIONS.has(key) && !(table === 'identity' && FIXED_WORD_GATES.has(id.split('.')[0]));
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const isRows = (value: unknown, min: number): value is string[] => Array.isArray(value) && value.length >= min && value.length <= ROWS_MAX
  && value.every((row) => typeof row === 'string' && row.length <= ROW_MAX);
const onlyKeys = (value: Record<string, unknown>, keys: readonly string[]): boolean => Object.keys(value).every((key) => keys.includes(key));

export type ParsedScreenRulesUpdate = { ok: true; update: ScreenRulesUpdate } | { ok: false; reason: string };

/**
 * An update as decoded JSON, checked in full but for how long its patterns
 * take (signedUpdate.ts times them): anything it does not know is refused, so
 * a later format is never half read.
 */
export function parseScreenRulesUpdate(raw: unknown): ParsedScreenRulesUpdate {
  const refuse = (reason: string): ParsedScreenRulesUpdate => ({ ok: false, reason });
  if (!isRecord(raw) || raw.schema !== 1) return refuse('not a schema 1 update');
  if (!onlyKeys(raw, ['schema', 'revision', 'rules'])) return refuse('has an unknown field');
  if (!Number.isSafeInteger(raw.revision) || (raw.revision as number) < 1) return refuse('has no revision');
  if (!isRecord(raw.rules) || Object.keys(raw.rules).length > RULES_MAX) return refuse(`must hold at most ${RULES_MAX} rules`);
  for (const [key, rule] of Object.entries(raw.rules)) {
    if (!find(key)) return refuse(`names an unknown rule: ${key.slice(0, 80)}`);
    if (!updatable(key)) return refuse(`${key} is changed only by a release`);
    if (!isRecord(rule) || !onlyKeys(rule, ['pattern', 'flags', 'match', 'skip'])) return refuse(`${key} has an unknown field`);
    const { pattern, flags = '', match, skip = [] } = rule;
    if (typeof pattern !== 'string' || typeof flags !== 'string') return refuse(`${key} has no pattern`);
    const problem = patternProblem(pattern, flags);
    if (problem) return refuse(`${key} ${problem}`);
    if (!isRows(match, 1) || !isRows(skip, 0)) return refuse(`${key} needs 1 to ${ROWS_MAX} example rows`);
    const re = new RegExp(pattern, flags);
    if (!match.every((row) => re.test(row))) return refuse(`${key} does not match its own example`);
    if ([...skip, ...PLAIN_ROWS].some((row) => re.test(row))) return refuse(`${key} matches a row it must not`);
    const sample = SCREEN_RULE_SAMPLES[key].find((row) => !re.test(row));
    if (sample !== undefined) return refuse(`${key} no longer matches a row it is for: ${JSON.stringify(sample)}`);
    const was = bundledPattern(key);
    const other = ALL_SAMPLES.find((row) => re.test(row) && !was.test(row));
    if (other !== undefined) return refuse(`${key} matches a row of another rule: ${JSON.stringify(other)}`);
  }
  return { ok: true, update: raw as unknown as ScreenRulesUpdate };
}

/** The bundled patterns of the rules an update replaced. */
const bundled = new Map<string, { source: string; flags: string }>();
let revision = SCREEN_RULES_FILE.revision;
const listeners = new Set<() => void>();

/** The revision in force: the bundled one, or the update's. */
export function screenRulesRevision(): number {
  return revision;
}

/** An update is in force. */
export function screenRulesUpdated(): boolean {
  return bundled.size > 0;
}

/** Called after the rules in force changed, for a reader that keeps something made from a pattern. */
export function onScreenRulesChanged(listener: () => void): void {
  listeners.add(listener);
}

/**
 * Put a parsed update in force, or the bundled rules back (null). One no newer
 * than the bundled rules puts those back: this release already has what it
 * fixed. Returns the revision in force.
 */
export function applyScreenRules(update: ScreenRulesUpdate | null): number {
  const next = update && update.revision > SCREEN_RULES_FILE.revision ? update : null;
  // Every reader holds the table's own RegExp, many since startup, so the
  // pattern is changed inside it: `compile` gives the object a new source and
  // flags. JS runs one thing at a time, so no reader sees half an update.
  const set = (key: string, source: string, flags: string): void => { find(key)?.rule.pattern.compile(source, flags); };
  for (const [key, was] of bundled) set(key, was.source, was.flags);
  bundled.clear();
  for (const [key, rule] of Object.entries(next?.rules ?? {})) {
    const pattern = find(key)?.rule.pattern;
    if (!pattern) continue;
    bundled.set(key, { source: pattern.source, flags: pattern.flags });
    set(key, rule.pattern, rule.flags ?? '');
  }
  revision = next?.revision ?? SCREEN_RULES_FILE.revision;
  for (const listener of listeners) listener();
  return revision;
}
