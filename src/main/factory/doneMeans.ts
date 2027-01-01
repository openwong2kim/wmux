// What has to be true for a bot's code task to count as done.
//
// A bot that calls a code preset (default, repro, maintain) sends `done_means`
// with its fan-out: one text per title, each line one check. Main keeps the
// lines on the task's ledger row (LedgerDispatch.criteria) and puts them in
// the worker's prompt, whose report answers them one by one. Nothing is graded
// by them: the system gate judges a code task as before.
//
// A call that cannot carry the argument gets the preset's own lines instead: a
// workflow's step, a request held before it existed, and a session whose
// tools do not list it (its tool leaves the field out; the present one sends
// null when the bot gave none, src/mcp/fanout.ts).

import { TASK_CRITERIA_MAX, TASK_CRITERION_MAX_CHARS } from '../../shared/nonCodeTaskEvidence';
import { hasHiddenText } from '../../shared/botTextScan';
import { LEDGER_SUMMARY_MAX_BYTES } from '../../daemon/ledger/TaskLedger';
import { FANOUT_PROMPT_MAX_BYTES } from '../../shared/workTask';
import { secretValueKind } from '../../shared/secretGuard';
import { redactStoredSecrets } from './secretRedaction';

const SHAPE = `one text per title, each line one thing that must be true, at most ${TASK_CRITERIA_MAX} lines of ${TASK_CRITERION_MAX_CHARS} characters. For example: ["A new test fails without the change and passes with it\\nThe settings page still saves"]`;

/** What a bot that left it out is told: exactly what to send. */
export function doneMeansMissing(preset: string, titles: number): string {
  return `a task with preset "${preset}" says when it counts as done. Nothing was started. Send the same call again, with the same idempotency_key, and done_means, an array of ${titles}: ${SHAPE}`;
}

/** `done_means` as sent, as criteria per title. */
export function parseDoneMeans(raw: unknown, titles: number): { criteria: string[][] } | { error: string } {
  if (!Array.isArray(raw) || !raw.every((t): t is string => typeof t === 'string')) return { error: `done_means is an array: ${SHAPE}` };
  if (raw.length !== titles) return { error: `done_means has ${raw.length} entries but there are ${titles} titles: ${SHAPE}` };
  const criteria: string[][] = [];
  for (const [k, sent] of raw.entries()) {
    // Before it is split: a stored value may be wrapped over two lines.
    const text = redactStoredSecrets(sent);
    const lines = text.split(/\r\n?|\n/).map((l) => l.replace(/[ \t]+/g, ' ').trim().replace(/^[-*•] /, '').trim()).filter((l) => l.length > 0);
    if (lines.length === 0) return { error: `done_means[${k}] is empty: ${SHAPE}` };
    if (lines.length > TASK_CRITERIA_MAX) return { error: `done_means[${k}] has ${lines.length} lines: ${SHAPE}` };
    const kept: string[] = [];
    for (const line of lines) {
      if (hasHiddenText(line)) return { error: `done_means[${k}] holds characters that do not show; write it again without them` };
      const kind = secretValueKind(line);
      if (kind) return { error: `done_means[${k}] holds a key (${kind}); a secret goes through secret_request, never into a task's text` };
      if (line.length > TASK_CRITERION_MAX_CHARS) return { error: `done_means[${k}] has a line of ${line.length} characters: ${SHAPE}` };
      kept.push(line);
    }
    criteria.push(kept);
  }
  return { criteria };
}

/** The part of a worker's prompt that states its criteria. */
export function doneMeansNote(criteria: readonly string[]): string {
  return [
    '## Done means',
    '',
    'This task counts as done when each of these is true:',
    ...criteria.map((c) => `- ${c}`),
    '',
    `In your ledger summary, after the link and the outcome, say in a few words for each of them whether it holds and how you checked it. The summary keeps ${LEDGER_SUMMARY_MAX_BYTES} bytes; what is past them is cut.`,
    'When one cannot hold, an outcome your instructions above allow (no-repro, no-drift, an answered question) is still reported their way, and says so. Otherwise report input_required and name it.',
  ].join('\n');
}

/** A bot's own words to a worker, for the owner's window (taskAsks.ts): the
 *  criteria it gave are among them, the preset's own lines are not. */
export function askedWords(text: string, given: readonly string[] | undefined): string {
  return given ? `${text}\n\nDone means:\n${given.map((c) => `- ${c}`).join('\n')}` : text;
}

/** Each task's own prompt with its criteria. With `fits` (the preset's own
 *  lines), a task whose prompt has no room for them starts without: a request
 *  that ran before is not refused for its length now. */
export function withDoneMeans(shared: string, own: readonly string[], criteria: readonly (readonly string[])[], fits = false): string[] {
  return own.map((text, k) => {
    const full = [text, doneMeansNote(criteria[k])].filter((t) => t.length > 0).join('\n\n');
    return fits && Buffer.byteLength(`${shared}\n\n${full}`, 'utf8') > FANOUT_PROMPT_MAX_BYTES ? text : full;
  });
}
