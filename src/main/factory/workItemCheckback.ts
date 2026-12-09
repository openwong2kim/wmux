// Waiting work item check-back: an item that has sat in `waiting` for
// CHECKBACK_AFTER_DAYS with nothing set to wake its bot gets one nudge per
// waiting episode, a `checkback` wake naming its number (wakePrompt.ts), so
// the bot re-checks it and sets a new wait, moves it or closes it.
//
// The wake carries no outside text: the timer, item numbers and one fixed
// sentence are all system-made, so it is clean and not guest (wakeTaint.ts).
// An item is checked back only while every text field it holds is known to
// come from the owner or a clean wake (botWorkItems.ts checkbackDue).
//
// Gates as a routine's (RoutineStore.canRun): the bot is on, not parked by
// the owner or an error, and "Run bots" is on. One wake per bot per sweep,
// at most CHECKBACK_PER_WAKE items, at most CHECKBACK_WAKES_PER_DAY wakes per
// bot per local day; items over a cap wait for a later sweep, unmarked.
import { isOwnHermesEngine, type BotProfile } from '../../shared/bot';
import { dmThreadId } from '../../shared/room';
import { CHECKBACK_PER_WAKE, CHECKBACK_WAKES_PER_DAY, type WorkItemsFile } from '../../shared/botWorkItem';
import type { WakeItem } from '../../shared/wake';
import { checkbackDue, markCheckedBack, type AskOpen, type BotWorkItemStore } from './botWorkItems';
import type { WakeQueue, WakeSinkApi } from './wakeQueue';
import { localDay } from './morningSchedule';

export const CHECKBACK_SWEEP_MS = 15 * 60_000;

export interface CheckbackPorts {
  store: () => Pick<BotWorkItemStore, 'read' | 'mutate'> | null;
  /** The enabled bots (guest workspaces' not included). */
  bots: () => BotProfile[];
  wakes: () => (WakeSinkApi & Partial<Pick<WakeQueue, 'list'>>) | null;
  factoryEnabled: () => boolean;
  askOpen: AskOpen;
  /** The owner's local day of a time (morningSchedule.ts). */
  day?: (t: number) => string;
  log?: (msg: string) => void;
}

/** The same rule as RoutineStore.canRun. Pure. */
export function checkbackBotCanRun(bot: Pick<BotProfile, 'enabled' | 'parked'>, factoryEnabled: boolean): boolean {
  return bot.enabled && bot.parked?.reason !== 'human' && bot.parked?.reason !== 'error' && factoryEnabled;
}

/** Check-back wakes sent on `day`: the distinct check-back times on it
 *  (one wake marks all its items with the same time). Pure. */
export function checkbacksOn(file: WorkItemsFile, day: string, dayOf: (t: number) => string): number {
  return new Set(file.items.flatMap((i) => i.checkedBackAt !== undefined && dayOf(i.checkedBackAt) === day ? [i.checkedBackAt] : [])).size;
}

const LIVE: WakeItem['state'][] = ['queued', 'running', 'parked'];

/** One sweep over every bot; returns the wakes sent. */
export async function runCheckbacks(ports: CheckbackPorts): Promise<number> {
  const store = ports.store();
  const wakes = ports.wakes();
  if (!store || !wakes) return 0;
  let factoryOn: boolean;
  try { factoryOn = ports.factoryEnabled(); } catch { return 0; }
  if (!factoryOn) return 0;
  const dayOf = ports.day ?? localDay;
  let sent = 0;
  for (const bot of ports.bots()) {
    if (!checkbackBotCanRun(bot, factoryOn)) continue;
    // My Hermes runs only the owner's own words (myHermesTurn.ts): it would refuse the wake.
    if (isOwnHermesEngine(bot.engine)) continue;
    // One that has not run yet is still on its way.
    try {
      if (wakes.list?.({ botId: bot.id, states: LIVE }).some((w) => w.reason.kind === 'checkback')) continue;
    } catch { continue; }
    const result = await store.mutate(bot.id, 'system', (file, at) => {
      if (checkbacksOn(file, dayOf(at), dayOf) >= CHECKBACK_WAKES_PER_DAY) return { ok: false };
      const due = file.items.filter((i) => checkbackDue(i, ports.askOpen, at))
        .sort((a, b) => (a.waitingSince ?? 0) - (b.waitingSince ?? 0))
        .slice(0, CHECKBACK_PER_WAKE)
        .map((i) => i.n);
      if (due.length === 0) return { ok: false };
      let item: WakeItem | null = null;
      try {
        item = wakes.enqueue({ botId: bot.id, workspaceId: bot.workspaceId, reason: { kind: 'checkback', items: due }, priority: 2, threadId: dmThreadId(bot.id) });
      } catch (err) {
        ports.log?.(`check-back wake for ${bot.id} not queued: ${String(err)}`);
      }
      // Marked only once the wake is queued: a refused one tries again later.
      if (!item) return { ok: false };
      markCheckedBack(file, due, at);
      return { ok: true };
    }, { grows: false });
    if (result.ok) sent += 1;
  }
  return sent;
}

/** Sweep once soon after start, then every CHECKBACK_SWEEP_MS; returns the stop. */
export function startCheckbacks(ports: CheckbackPorts): () => void {
  let running = false;
  const sweep = () => {
    if (running) return;
    running = true;
    void runCheckbacks(ports)
      .catch((err) => ports.log?.(`check-back sweep failed: ${String(err)}`))
      .finally(() => { running = false; });
  };
  const first = setTimeout(sweep, 0);
  const every = setInterval(sweep, CHECKBACK_SWEEP_MS);
  first.unref?.();
  every.unref?.();
  return () => { clearTimeout(first); clearInterval(every); };
}
