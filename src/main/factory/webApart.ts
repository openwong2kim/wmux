// ─── A Hermes bot's web use, and what is kept from it ──────────────────────
//
// Hermes goes to the web with tools of its own: it does not ask wmux before a
// search or a page, and wmux cannot turn them off for one bot. So for a bot
// whose `web` is set (shared/bot.ts botWebApart: every new one, and one whose
// owner asked for it):
//   - a web tool marks the conversation as having read outside text the moment
//     Hermes says it started (AcpBrainAdapter toolStarted), and the turn ends
//     when that mark cannot be saved;
//   - a signed-in connection's data never reaches it: the report of a task
//     that used one goes on a card in the bot's 1:1, for the owner, and is
//     left out of the wake; its rooms, panes and rows leave it out too
//     (conversationMarks.ts signedInStaysOut);
//   - a conversation that may hold such data from before gets no wake at all
//     (BotRuntime.ts), until the owner starts a new one.
// A bot with `web` not set works as it always did.

import { createHash } from 'node:crypto';
import { botWebApart, type BotProfile } from '../../shared/bot';
import type { Fact } from '../../shared/facts';
import type { LedgerEntry, LedgerStatus } from '../../shared/ledger';
import { dmThreadId, type CardMarks } from '../../shared/room';
import { ROOM_FILE_LIMITS } from '../../shared/roomFiles';
import type { WakeItem } from '../../shared/wake';
import { getBotStore } from './botStore';
import { markConversationSaved } from './conversationMarks';
import type { RoomFileStore } from './roomFiles';
import type { RoomWriter } from './roomWriter';
import { taskIdOfFactId } from './wakePrompt';

const WEB_TOOLS: ReadonlySet<string> = new Set(['web_search', 'web_extract']);
/** The longest a turn waits for the mark to reach the disk. */
const SAVE_MS = 5_000;

export function webApart(botId: string): boolean {
  return botWebApart(getBotStore()?.get(botId));
}

/** A tool of a Hermes bot started: a web one marks its conversation, in memory
 *  before this returns; whether that was saved, or nothing for another tool or
 *  bot. */
export function markHermesWebUse(botId: string, tool: string, apart: (botId: string) => boolean = webApart): Promise<boolean> | undefined {
  if (!WEB_TOOLS.has(tool) || !apart(botId)) return undefined;
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    markConversationSaved(botId, 'tainted').then(() => true),
    new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), SAVE_MS); }),
  ]).catch((err) => {
    console.warn(`[factory] web use of ${botId}: its conversation could not be saved: ${String(err)}`);
    return false;
  }).finally(() => clearTimeout(timer));
}

export interface ApartResultPorts {
  writer: () => Pick<RoomWriter, 'post'> | null;
  task: (taskId: string) => LedgerEntry | null;
  /** The task a fact names, for one whose id does not (a pane's). */
  factTask: (factId: string) => string | null;
  fileStore: () => Pick<RoomFileStore, 'copyIn' | 'remove'> | null;
  /** Where the bot's research tasks' folders are: only such a task may use a
   *  signed-in connection (connectors/workerGateway.ts). */
  taskRoot: (botId: string) => string;
}

/** Say in the wake's thread why such a bot was not sent it, with what the facts
 *  of a facts wake told. */
export function noteWebApart(writer: Pick<RoomWriter, 'post'> | null, profile: Pick<BotProfile, 'id' | 'name' | 'workspaceId'>, item: Pick<WakeItem, 'id' | 'threadId' | 'reason'>, conversation: string, facts: readonly Fact[] = []): void {
  const body = facts.map(factLine).join('\n').trim();
  writer?.post({
    workspaceId: profile.workspaceId,
    ...(item.threadId ? { threadId: item.threadId } : {}),
    kind: 'status', actor: { kind: 'system' },
    title: `${profile.name} was not sent this: its conversation may hold signed-in data, and it goes to the web by itself. Start a new conversation with it.`,
    ...(body ? { body } : {}),
    notice: { code: 'wake.apart', args: { bot: profile.name } },
    refs: { botId: profile.id },
    clientPostId: `web-apart:${item.reason.kind !== 'routine' ? item.id : `${profile.id}:${conversation}`}`,
  });
}

/** One fact in a line or two: what it is about, and its words. */
function factLine(f: Fact): string {
  const p = f.payload ?? {};
  const words = (v: unknown, max: number): string => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');
  const title = words(p.title, 200);
  const more = words(p.summary, 600) || words(p.body, 600) || words(p.answer, 600);
  const what = `${f.kind}${f.ref?.pr !== undefined ? ` #${f.ref.pr}` : f.ref?.issue !== undefined ? ` #${f.ref.issue}` : ''}`;
  return `- ${what}${title ? `: ${title}` : ''}${more ? `\n  ${more}` : ''}`;
}

const TASK_TITLE_MAX = 100;
/** A task that is done, one way or another; in any other state its worker is
 *  there and waits. */
const REPORTED: ReadonlySet<LedgerStatus> = new Set<LedgerStatus>(['review_requested', 'completed', 'failed', 'cancelled']);

/** Put what the tasks behind `factIds` reported on cards in the bot's 1:1, for
 *  the owner alone (the marks keep them from every bot), one per report.
 *  `files`: what each done task's report hands over, by task id.
 *  Throws when a card could not be written: the wake is tried again. */
export function postApartResults(ports: ApartResultPorts, profile: Pick<BotProfile, 'id' | 'workspaceId' | 'role'>, item: Pick<WakeItem, 'id'>, factIds: readonly string[], files: ReadonlyMap<string, { files: readonly string[] }>): void {
  const writer = ports.writer();
  if (!writer) throw new Error('the room is not ready');
  const threadId = dmThreadId(profile.id);
  const post = (input: Omit<Parameters<RoomWriter['post']>[0], 'workspaceId' | 'threadId'>) => {
    const r = writer.post({ workspaceId: profile.workspaceId, threadId, ...input });
    if (!r.ok) throw new Error(`a card for the owner was not written: ${r.message}`);
  };
  const taskIds = new Set(factIds.map((id) => taskIdOfFactId(id) ?? ports.factTask(id)));
  for (const taskId of taskIds) {
    const row = taskId ? ports.task(taskId) : undefined;
    // Never a live conversation's id: no bot reads the card as its own words.
    const marks: CardMarks = { botId: profile.id, conversation: `task:${taskId ?? 'unknown'}`, tainted: true, signedIn: true };
    if (!row) {
      post({
        kind: 'status', actor: { kind: 'system' }, marks, clientPostId: `apart:${item.id}:${taskId ?? 'unknown'}`,
        title: 'This bot was not told of some of its work: wmux could not check whether it used a signed-in connection. Look at its workers.',
        notice: { code: 'task.apartUnknown' },
      });
      continue;
    }
    const title = [...row.title].slice(0, TASK_TITLE_MAX).join('');
    const store = ports.fileStore();
    const copied: NonNullable<Parameters<RoomWriter['post']>[0]['files']> = [];
    const left: string[] = [];
    for (const file of files.get(row.id)?.files ?? []) {
      const r = store?.copyIn(profile.workspaceId, file, [ports.taskRoot(profile.id)]);
      if (r?.ok) copied.push(r.file);
      else left.push(file);
    }
    // The same report told twice (reported, then completed) is one card.
    const words = [row.summary?.trim() || row.evidence?.summary?.trim() || '', ...left].filter(Boolean).join('\n\n');
    const key = `apart:${row.id}:${createHash('sha256').update(words || row.status).digest('hex').slice(0, 16)}`;
    post({
      kind: 'status', actor: { kind: 'system' }, marks, clientPostId: key,
      ...(!REPORTED.has(row.status)
        ? { title: `"${title}": its worker is waiting for an answer. This bot goes to the web by itself, so it was not told. Answer in the worker's pane.`, ...(words ? { body: words } : {}), notice: { code: 'task.apartWaiting', args: { title } } }
        : words ? { title: `"${title}": its worker's report is on this card. This bot goes to the web by itself, so it was not given it.`, body: words, notice: { code: 'task.apart', args: { title } } }
        : { title: `"${title}": its worker wrote no report. This bot goes to the web by itself, so it was not told.`, notice: { code: 'task.apartEmpty', args: { title } } }),
      refs: { taskId: row.id },
    });
    // Files ride on a bot's card (RoomCard.files), on the phone too.
    for (let at = 0; at < copied.length; at += ROOM_FILE_LIMITS.PER_CARD) {
      const some = copied.slice(at, at + ROOM_FILE_LIMITS.PER_CARD);
      const r = writer.post({ workspaceId: profile.workspaceId, threadId, kind: 'status', actor: { kind: 'bot', workspaceId: profile.workspaceId, botId: profile.id }, title, files: some, marks, clientPostId: `${key}:files:${at}` });
      if (!r.ok || r.duplicate) store?.remove(profile.workspaceId, some.map((f) => f.id));
      if (!r.ok) throw new Error(`the files of "${title}" were not posted: ${r.message}`);
    }
  }
}
