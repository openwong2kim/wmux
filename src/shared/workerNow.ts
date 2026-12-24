// What a bot's worker does, for the owner's eyes: the line on its row and the
// steps in its panel. Commands, file names and hosts can come from outside
// text, so this never goes into the bot's conversation, a card or the ledger.

import { parseActivity, type ActivityVerb } from './activityVerb';
import { flattenAgentText } from './assistantPreview';
import { redactSecrets } from './redactSecrets';

/** Longest target shown, in characters. */
export const WORKER_TARGET_MAX = 48;

export interface WorkerStep {
  verb: ActivityVerb;
  /** What it acted on, as plain text; '' when that is not shown. */
  target: string;
}

/** Programs whose next word says what they do. */
const WITH_SUBCOMMAND = new Set(['npm', 'pnpm', 'yarn', 'git', 'cargo', 'go', 'docker']);

/** The program a command line starts, with the subcommand of a known few and
 *  without its arguments: they can hold a
 *  credential, and the line was cut, so half of one is not recognised. A
 *  leading `NAME=value` is skipped only when the value is one bare word: where
 *  a quoted or computed one ends cannot be told here. '' when not plain. */
function programOf(command: string): string {
  let rest = command.trim();
  while (/^[A-Za-z_]\w*=/.test(rest)) {
    const bare = /^\w+=[\w./:@%+,~-]*(?: |$)/.exec(rest);
    if (!bare) return '';
    rest = rest.slice(bare[0].length).trimStart();
  }
  const [first, next = ''] = rest.split(' ');
  const name = first.split('/').pop() ?? '';
  if (!/^[A-Za-z][\w.+-]{0,23}$/.test(name)) return '';
  return WITH_SUBCOMMAND.has(name) && /^[a-z][a-z-]{1,15}$/.test(next) ? `${name} ${next}` : name;
}

/** An activity line (shared/activitySummary.ts) as a step; null for none. */
export function workerStep(summary: string | undefined | null): WorkerStep | null {
  const parsed = parseActivity(flattenAgentText(summary ?? '').replace(/\p{Cf}/gu, ''));
  if (!parsed) return null;
  const target = redactSecrets(parsed.verb === 'ran' ? programOf(parsed.target) : parsed.target);
  const chars = [...target];
  return { verb: parsed.verb, target: chars.length > WORKER_TARGET_MAX ? `${chars.slice(0, WORKER_TARGET_MAX - 1).join('')}…` : target };
}

/** One line of the steps: the same verb in a row is one line with a count. */
export interface WorkerStepLine extends WorkerStep { count: number }

/** `steps` with the same verb in a row joined. Pure. */
export function joinSteps(steps: readonly WorkerStep[]): WorkerStepLine[] {
  const out: WorkerStepLine[] = [];
  for (const step of steps) {
    const last = out[out.length - 1];
    if (last && last.verb === step.verb) { last.count += 1; last.target = step.target; } else out.push({ ...step, count: 1 });
  }
  return out;
}

/** A worker's steps so far, read from its own transcript. */
export interface WorkerSteps {
  /** Tool calls since its conversation began. */
  count: number;
  /** Its first and its newest entry, epoch ms. */
  startedAt?: number;
  lastAt?: number;
  /** The newest steps, oldest first. */
  recent: WorkerStep[];
}

export const WORKER_STEPS_SHOWN = 30;

/** `reading`: a long transcript is not read to its end yet; ask again. Null:
 *  the steps cannot be counted. */
export type WorkerStepsReply = WorkerSteps | 'reading' | null;
