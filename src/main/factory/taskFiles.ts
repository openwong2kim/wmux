// ─── A bot adds files to what its task may change ───────────────────────────
//
// Main pushes a task started with `files` only while its branch changed
// nothing else (worktask/agreedFiles.ts). A worker that needs another file
// asks its bot, and the bot answers with a message to it (worker_message, or
// worker_resume for an ended task) holding one line of its own:
//
//   add files: src/a.ts, docs/*.md
//
// Main then writes these to the task's row, beside the list agreed at the
// start and with the time (LedgerDispatch.filesAdded). The line counts only
//   - once the message reached the worker, under every rule the message has;
//   - from a turn and a conversation that carried no outside text, and for a
//     task whose list the owner did not read on a card; or, for either, when
//     the owner allowed exactly this message on its own card (keyAsk.ts),
//     which shows the whole text. A clean turn's message for a list they read
//     raises that card;
//   - as exactly that line, with paths the start would take and none that
//     covers the whole repository.
// Otherwise the message goes as it is, nothing is added, and the bot is told.

import type { LedgerEntry } from '../../shared/ledger';
import { ADD_FILES_PREFIX, allowedFilesOf, filesToAdd, ownerReadFiles, parseAddFiles, shownPath } from '../../shared/agreedFiles';

/** What a message's `add files:` line will do, judged when it is asked. */
export type AddFilesPlan = (AddsFiles & { needsOwner: string | null }) | { why: string };

/** Files a message adds once the owner allowed it (keyAsk.ts). `clean`: they
 *  are asked; otherwise only a yes they gave already counts. */
export interface AddsFiles {
  files: string[];
  clean: boolean;
  /** The task was started from outside text (not known: true). */
  taskTainted: boolean;
}

/** What the owner's yes to the message is needed for, as the last argument of
 *  askWords: none when its line adds nothing or needs no yes. Pure. */
export function addsForOwner(plan: AddFilesPlan | null | undefined): [] | [AddsFiles] {
  return plan && 'files' in plan && plan.needsOwner ? [{ files: plan.files, clean: plan.clean, taskTainted: plan.taskTainted }] : [];
}

/** Judge the text of a bot's message to its task's worker; null: it has no
 *  such line. `clean`: neither the bot's turn nor its conversation carried
 *  outside text. Pure. */
export function planAddFiles(row: Pick<LedgerEntry, 'dispatch'> | null, text: string, clean: boolean): AddFilesPlan | null {
  const said = parseAddFiles(text);
  if (!said) return null;
  if ('error' in said) return { why: said.error };
  const d = row?.dispatch;
  if (!d?.files?.length) return { why: 'this task was started with no list of files, so nothing holds it back' };
  const fresh = filesToAdd(d, said.files);
  if ('error' in fresh) return { why: fresh.error };
  // All on the list already: nothing to ask about.
  const needsOwner = fresh.length === 0 ? null : !clean
    ? 'this turn or its conversation carried outside text'
    : ownerReadFiles(d) ? 'the owner read this task\'s list on a card' : null;
  return { files: said.files, needsOwner, clean, taskTainted: d.origin?.tainted !== false };
}

/** Carry out a plan once its message was delivered. Resolves with what the
 *  bot is told. Never throws. */
export async function runAddFiles(plan: AddFilesPlan, ownerAllowed: boolean, add: ((files: readonly string[]) => Promise<string | null>) | undefined): Promise<string> {
  const no = (why: string): string => `The "${ADD_FILES_PREFIX.trim()}" line added nothing: ${why}. The message itself was delivered.`;
  if ('why' in plan) return no(plan.why);
  if (plan.needsOwner && !ownerAllowed && plan.clean) return no(`${plan.needsOwner}, and they cannot be asked now; send the line again later`);
  if (plan.needsOwner && !ownerAllowed) return no(`${plan.needsOwner}, and then only a message the owner allowed on its own card adds files. Sending it again changes nothing: have the worker take the change out, or tell the owner, who can publish the branch with their own Create PR button`);
  if (!add) return no('the task\'s record cannot be written now');
  try {
    const refused = await add(plan.files);
    return refused ? no(refused) : `Added to the files this task may change: ${plan.files.map(shownPath).join(', ')}.`;
  } catch {
    return no('the task\'s record could not be written; send it again');
  }
}

/** What a bot answering a waiting worker is told when it added nothing.
 *  `clean`: as planAddFiles. */
export function agreedFilesHint(row: Pick<LedgerEntry, 'status' | 'dispatch'>, clean: boolean): string | undefined {
  const files = allowedFilesOf(row.dispatch);
  if (row.status !== 'input_required' || files.length === 0) return undefined;
  const held = `wmux pushes this task only while it changes nothing outside ${files.map(shownPath).join(', ')}.`;
  const read = ownerReadFiles(row.dispatch);
  if (read && !clean) return `${held} The owner read that list on a card, so you cannot add to it by yourself: have the worker take other changes out, or tell the owner, who can publish the branch with their own Create PR button.`;
  return `${held} To allow more, put a line of its own in a message to it: "${ADD_FILES_PREFIX}path, path".${read ? ' The owner read that list on a card, so they are asked first.' : ''}`;
}
