import type { BotProfile } from '../../shared/bot';
import { routineTexts } from '../../shared/botRoutine';
import type { SavedElsewhere } from '../../shared/botSavedFrom';
import { WORK_ITEM_TEXT_KEYS, type WorkItem, type WorkItemTextKey } from '../../shared/botWorkItem';
import { storedNotes } from './botMemory';
import { removedTexts } from './botMemoryRemoved';
import { getBotStore } from './botStore';
import { getBotWorkItemStore, itemSearched } from './botWorkItems';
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
  return r?.botId === botId ? getSavedFrom(wmuxDir).of(botId, routineTexts(r)) : null;
}

/** What a bot keeps outside its notes and may have from a folder: its job, its
 *  routines, the items it is given again, closed ones its search finds too. For
 *  the list under its notes. */
export function savedElsewhere(wmuxDir: string, botId: string): SavedElsewhere[] {
  const job = getBotStore()?.get(botId)?.job;
  const all: SavedElsewhere[] = [
    ...(job ? [{ kind: 'job' as const, title: '', texts: [job] }] : []),
    ...(getRoutineStore()?.list(botId) ?? []).map((r) => ({ kind: 'routine' as const, title: r.title, texts: routineTexts(r) })),
    ...(getBotWorkItemStore()?.read(botId)?.items ?? []).filter((i) => itemSearched(i, Date.now())).map((i) => ({ kind: 'item' as const, title: i.title, texts: itemTexts(i) })),
  ];
  return all.filter((x) => getSavedFrom(wmuxDir).folders(botId, x.texts) !== null);
}

/** Every text a bot has saved and can be given again. Throws when some of them
 *  cannot be read (RoutineStore.textsOf). */
export function savedTextsOf(wmuxDir: string, botId: string): string[] {
  const bot = getBotStore()?.get(botId);
  return [
    ...(bot ? startTexts(wmuxDir, bot) : []),
    // Whatever its engine loads now, and what a read or an undo brings back
    // (the history has hashes only: its texts are among the removed).
    ...storedNotes(wmuxDir, botId),
    ...removedTexts(wmuxDir, botId),
    ...(getRoutineStore()?.textsOf(botId) ?? []),
    ...(getBotWorkItemStore()?.read(botId)?.items ?? []).flatMap(itemTexts),
  ];
}
