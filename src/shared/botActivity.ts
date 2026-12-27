// ─── What a bot did, in one list ───────────────────────────────────────────
//
// The Activity list beside a bot's 1:1 (main/factory/botActivity.ts gathers
// it, the main window draws it): what the bot did in the last 30 days, from
// records wmux keeps anyway, and what of it went out of this computer. For
// the owner's window alone (main-window IPC): no tool, fact or prompt hands
// any of it to a bot.
//
// It says only what wmux knows. No command's text, no key's value, and
// nothing from a connected folder or a repository. What wmux cannot know is
// said beside the list (`notes`; wentOut). Never that nothing left this
// computer: each turn goes to the AI service.
import type { ActAction } from './botApproval';
import type { TaskReach } from './ledger';
import type { ThreadId } from './room';

/** Main-window IPC (operator only; the main window's top frame). */
export const BOT_ACTIVITY_IPC = { list: 'factory:bot-activity:list', reads: 'factory:bot-activity:reads' } as const;

/** The connections a bot looks things up in itself, one for each app, and when it
 *  last did: for the line under it in the bot's settings. */
export type BotAppReads = { ok: true; apps: { connectorId: string; last?: number }[] } | { ok: false; error: string };

export const BOT_ACTIVITY_DAYS = 30;
export const BOT_ACTIVITY_MAX = 500;

export type BotActivityWhat =
  | { kind: 'task'; taskId: string; title: string; ended: 'done' | 'failed' | 'stopped' | 'working'; threadId?: ThreadId;
      /** The pull request opened from its branch, or its branch alone. */
      pr?: number; pushed?: true; url?: string }
  | { kind: 'routine'; routineId: string; title: string }
  /** An act main did after the owner's yes, a rule's, or (`lane`) by the
   *  merge lane. `unconfirmed`: it may have reached GitHub. */
  | { kind: 'act'; act: ActAction | 'merge' | 'push'; number?: number; tag?: string; repo?: string; url?: string; by?: 'lane'; unconfirmed?: true }
  /** `file`: absent once it is gone. */
  | { kind: 'file'; path: string; /** As it is shown. */ name: string; file?: { mediaType: string; bytes: number } }
  /** Keys, and connections whose sign-in was used, by name. */
  | { kind: 'keys'; keys: string[]; signIns: string[]; title?: string }
  /** Its own searches and the pages it opened that day: how many, not what. */
  | { kind: 'web'; searches: number; pages: number }
  /** It ran commands that day: how many is not known. */
  | { kind: 'commands' }
  /** Messages of the bot in a conversation a guest reads along in. */
  | { kind: 'guest'; name: string; threadId: ThreadId };

export type BotActivityRow = { id: string; at: number; /** It went out of this computer. */ out?: true } & BotActivityWhat;

/** What the list cannot tell. */
export interface BotActivityNotes {
  /** Tasks that could have sent something themselves, and of which no result
   *  is known: what they could reach (empty: not known). */
  tasks?: Exclude<TaskReach, 'research'>[];
  /** What it could reach before this time is not known: a task did not say,
   *  or wmux did not keep it yet. */
  unknownBefore?: number;
  /** The bot may have searched the web itself before this time, when its
   *  searches were not counted yet. */
  searchBefore?: number;
  /** It runs on an engine with tools of its own. */
  ownTools?: true;
  /** It had panes of the owner's to write to. */
  panes?: true;
  /** Records that do not go back the whole 30 days: from when they do, or
   *  not at all (they could not be read). */
  cut?: Array<{ what: BotActivityRecord; since?: number }>;
}

export type BotActivityRecord = 'tasks' | 'pushes' | 'acts' | 'guests' | 'messages' | 'keys' | 'commands' | 'files';

export type BotActivityList =
  | { ok: true; /** Newest first. */ rows: BotActivityRow[]; /** Older ones were left out. */ more?: true; notes: BotActivityNotes }
  | { ok: false; error: string };

/** The records of what went out; a gap in another one hides no such thing. */
export const OUT_RECORDS: ReadonlySet<BotActivityRecord> = new Set<BotActivityRecord>(['tasks', 'pushes', 'acts', 'guests', 'messages']);

/** `nothing`: wmux published nothing, and knows of nothing else that could
 *  have gone out. `not_by_wmux`: the notes say what it cannot tell. `some`: there are rows of it. Pure. */
export function wentOut(list: Extract<BotActivityList, { ok: true }>): 'nothing' | 'not_by_wmux' | 'some' {
  if (list.rows.some((r) => r.out)) return 'some';
  const { cut, ...known } = list.notes;
  return Object.keys(known).length > 0 || cut?.some((c) => OUT_RECORDS.has(c.what)) ? 'not_by_wmux' : 'nothing';
}
