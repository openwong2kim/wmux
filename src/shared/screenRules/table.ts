// The screen rules as data (#1904): the patterns the five tables beside this
// file hold are in rules.json, and this turns one table of it into the RegExps
// the readers use. Pure and dependency-free: main, the daemon and the renderer
// all bundle both files.
//
// Not every pattern matched against screen text is here. AgentDetector.ts keeps
// ten rows of its own (Claude's two footers, OpenClaude's prompt, Aider's
// applied edit, Qwen's mode footer, Antigravity's shortcuts and quota, Grok's
// three) and Qwen's approval question and end, and chatScreenGate.ts keeps its
// rows. patternCost.ts and its test do not see those.
//
// rules.json, by table and rule id:
//   agents   the agents that draw the row
//   reader   which reader matches it (each table's own module says what each is)
//   kind     what part of the screen it is; behaviour keys off this
//   pattern  the RegExp source, and `flags` when it has any
//   note     what the pattern was captured from, or why it is written so
// `revision` goes up by one with every change to a rule. What a
// pattern here may cost on the worst row a program can print is bounded by
// patternCost.ts and its test.
import type { AgentSlug } from '../agentIdentity';
import file from './rules.json';

export type ScreenRuleTable = keyof typeof file.tables;
export const SCREEN_RULES_FILE = file;

export interface ScreenRule<Reader extends string = string, Kind extends string = string> {
  readonly agents: readonly AgentSlug[];
  readonly reader: Reader;
  readonly kind: Kind;
  readonly pattern: RegExp;
}

/** One rule as the file holds it. */
export interface ScreenRuleData {
  agents: string[];
  reader: string;
  kind: string;
  pattern: string;
  flags?: string;
  note?: string;
}

/**
 * One table, ready to match. The readers and kinds are the table module's own
 * unions: the file is not typed that far, so screenRules/__tests__/rules.test.ts
 * holds every row to them.
 */
export function screenRuleTable<Id extends string, Reader extends string, Kind extends string>(
  rows: Readonly<Record<Id, ScreenRuleData>>,
): Readonly<Record<Id, ScreenRule<Reader, Kind>>> {
  const out = {} as Record<Id, ScreenRule<Reader, Kind>>;
  for (const id of Object.keys(rows) as Id[]) {
    const { agents, reader, kind, pattern, flags } = rows[id];
    out[id] = Object.freeze({ agents: agents as AgentSlug[], reader: reader as Reader, kind: kind as Kind, pattern: new RegExp(pattern, flags) });
  }
  return Object.freeze(out);
}
