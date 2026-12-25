import type { BotProfile } from '../../shared/bot';
import { WORK_ITEM_TEXT_KEYS, type WorkItem, type WorkItemTextKey } from '../../shared/botWorkItem';
import { storedNotes } from './botMemory';
import { getBotStore } from './botStore';
import { getBotWorkItemStore } from './botWorkItems';
import { getRoutineStore } from './routines';
import { getSavedFrom } from './savedFrom';

/** An item's words, which its bot is given whenever it reads the item. */
export function itemTexts(item: Partial<Pick<WorkItem, WorkItemTextKey>>): string[] {
  return WORK_ITEM_TEXT_KEYS.flatMap((k) => (typeof item[k] === 'string' ? [item[k] as string] : []));
}

/** The texts every session of a bot starts with: its job, and its notes where
 *  its engine loads them. */
function startTexts(wmuxDir: string, bot: Pick<BotProfile, 'id' | 'job' | 'engine'>): string[] {
  return [...(bot.job ? [bot.job] : []), ...(bot.engine.kind === 'claude-sdk' ? storedNotes(wmuxDir, bot.id) : [])];
}

/** The connected folders those come from, or null. */
export function foldersAtStart(wmuxDir: string, bot: Pick<BotProfile, 'id' | 'job' | 'engine'>): string[] | null {
  return getSavedFrom(wmuxDir).of(bot.id, startTexts(wmuxDir, bot));
}

/** Those of a bot's job, or null. */
export function foldersOfJob(wmuxDir: string, botId: string): string[] | null {
  const job = getBotStore()?.get(botId)?.job;
  return job ? getSavedFrom(wmuxDir).of(botId, [job]) : null;
}

/** Those of a routine's words, or null. */
export function foldersOfRoutine(wmuxDir: string, botId: string, routineId: string): string[] | null {
  const r = getRoutineStore()?.get(routineId);
  return r?.botId === botId ? getSavedFrom(wmuxDir).of(botId, [r.title, r.prompt]) : null;
}

/** Every text a bot has saved and can be given again (savedFrom.ts `via`). */
export function savedTextsOf(wmuxDir: string, botId: string): string[] {
  const bot = getBotStore()?.get(botId);
  return [
    ...(bot ? startTexts(wmuxDir, bot) : []),
    ...(getRoutineStore()?.list(botId) ?? []).flatMap((r) => [r.title, r.prompt]),
    ...(getBotWorkItemStore()?.read(botId)?.items ?? []).flatMap(itemTexts),
  ];
}
