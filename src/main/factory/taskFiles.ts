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
//     which shows the whole text;
//   - as exactly that line, with paths the start would take and none that
//     covers the whole repository.
// Otherwise the message goes as it is, nothing is added, and the bot is told.

import type { LedgerEntry } from '../../shared/ledger';
import { ADD_FILES_PREFIX, allowedFilesOf, parseAddFiles, shownPath } from '../../shared/agreedFiles';

/** What a message's `add files:` line will do, judged when it is asked. */
export type AddFilesPlan = { files: string[]; needsOwner: string | null } | { why: string };

/** Judge the text of a bot's message to its task's worker; null: it has no
 *  such line. `clean`: neither the bot's turn nor its conversation carried
 *  outside text. Pure. */
export function planAddFiles(row: Pick<LedgerEntry, 'dispatch'> | null, text: string, clean: boolean): AddFilesPlan | null {
  const said = parseAddFiles(text);
  if (!said) return null;
  if ('error' in said) return { why: said.error };
  const d = row?.dispatch;
  if (!d?.files?.length) return { why: 'this task was started with no list of files, so nothing holds it back' };
  // A row rebuilt from the task's stamp does not say what the owner read.
  const shown = d.filesShown === true || d.reconciled === true;
  const needsOwner = !clean
    ? 'this turn or its conversation carried outside text'
    : shown ? 'the owner read this task\'s list on a card' : null;
  return { files: said.files, needsOwner };
}

/** Carry out a plan once its message was delivered. Resolves with what the
 *  bot is told. Never throws. */
export async function runAddFiles(plan: AddFilesPlan, ownerAllowed: boolean, add: ((files: readonly string[]) => Promise<string | null>) | undefined): Promise<string> {
  const no = (why: string): string => `The "${ADD_FILES_PREFIX.trim()}" line added nothing: ${why}. The message itself was delivered.`;
  if ('why' in plan) return no(plan.why);
  if (plan.needsOwner && !ownerAllowed) return no(`${plan.needsOwner}, and only a message they allowed on its own card adds files then. The owner can publish the branch with their own Create PR button`);
  if (!add) return no('the task\'s record cannot be written now');
  try {
    const refused = await add(plan.files);
    return refused ? no(refused) : `Added to the files this task may change: ${plan.files.map(shownPath).join(', ')}.`;
  } catch {
    return no('the task\'s record could not be written; send it again');
  }
}

/** What a bot answering a waiting worker is told when it added nothing. */
export function agreedFilesHint(row: Pick<LedgerEntry, 'status' | 'dispatch'>): string | undefined {
  const files = allowedFilesOf(row.dispatch);
  if (row.status !== 'input_required' || files.length === 0) return undefined;
  return `wmux pushes this task only while it changes nothing outside ${files.map(shownPath).join(', ')}. To allow more, put a line of its own in a message to it: "${ADD_FILES_PREFIX}path, path".`;
}
