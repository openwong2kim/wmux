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
// Gates: the bot is on, not parked for any reason (a parked bot's wake would
// age out unrun, so it waits until it can run), and "Run bots" is on, each
// judged again inside the bot's own write. One wake per bot per sweep, at
// most CHECKBACK_PER_WAKE items, at most CHECKBACK_WAKES_PER_DAY wakes per
// bot per local day; items over a cap wait for a later sweep, unmarked. A
// check-back wake the queue drops unrun (expired, queue full, the bot turned
// off or removed) gives its items their episode back.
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
  /** False once the sweep was stopped: nothing more is queued. */
  active?: () => boolean;
}

/** Whether a check-back may be sent to `bot` now: on, not parked for any
 *  reason, not My Hermes (it runs only the owner's own words,
 *  myHermesTurn.ts), and "Run bots" on. Pure. */
export function checkbackBotCanRun(bot: Pick<BotProfile, 'enabled' | 'parked' | 'engine'>, factoryEnabled: boolean): boolean {
  return bot.enabled && !bot.parked && !isOwnHermesEngine(bot.engine) && factoryEnabled;
}

/** Check-back wakes sent on `day`: the distinct check-back times on it
 *  (one wake marks all its items with the same time). Pure. */
export function checkbacksOn(file: WorkItemsFile, day: string, dayOf: (t: number) => string): number {
  return new Set(file.items.flatMap((i) => i.checkedBackAt !== undefined && dayOf(i.checkedBackAt) === day ? [i.checkedBackAt] : [])).size;
}

/** A check-back wake left unrun: its items still waiting in the episode it
 *  marked lose the mark (and its event), so a later sweep checks back
 *  again. `at`: only the mark made then. */
export function undoCheckback(file: WorkItemsFile, items: readonly number[], at?: number): boolean {
  let changed = false;
  for (const i of file.items) {
    if (!items.includes(i.n) || i.status !== 'waiting' || i.checkedBackAt === undefined || i.waitingSince === undefined) continue;
    if (i.checkedBackAt <= i.waitingSince || (at !== undefined && i.checkedBackAt !== at)) continue;
    const mark = i.checkedBackAt;
    delete i.checkedBackAt;
    i.events = i.events.filter((e) => !(e.kind === 'checked_back' && e.at === mark));
    changed = true;
  }
  return changed;
}

/** The queue dropped a wake unrun (expired, queue full, the bot turned off or removed). */
export async function checkbackDropped(store: Pick<BotWorkItemStore, 'mutate'> | null, wake: WakeItem): Promise<void> {
  if (!store || wake.reason.kind !== 'checkback') return;
  const items = wake.reason.items;
  await store.mutate(wake.botId, 'system', (file) => ({ ok: undoCheckback(file, items) }), { grows: false });
}

const LIVE: WakeItem['state'][] = ['queued', 'running', 'parked'];

/** Bots with a check-back between its mark and its wake: one at a time. */
const pending = new Set<string>();

/** One sweep over every bot; returns the wakes sent. Each bot's items are
 *  marked and saved first, and only then is the wake queued (a queued wake
 *  may run at once): a mark that is not saved sends nothing, and a wake the
 *  queue refuses takes its mark back. */
export async function runCheckbacks(ports: CheckbackPorts): Promise<number> {
  const live = (): boolean => { try { return ports.active?.() !== false; } catch { return false; } };
  const dayOf = ports.day ?? localDay;
  /** The bot and the queue when a check-back may go to it now, else null. */
  const ready = (botId: string) => {
    if (!live() || !ports.factoryEnabled()) return null;
    const bot = ports.bots().find((b) => b.id === botId);
    const wakes = ports.wakes();
    if (!bot || !wakes || !checkbackBotCanRun(bot, true)) return null;
    // One that has not run yet is still on its way.
    if (wakes.list?.({ botId, states: LIVE }).some((w) => w.reason.kind === 'checkback')) return null;
    return { bot, wakes };
  };
  let listed: BotProfile[];
  try { listed = ports.bots(); } catch { return 0; }
  let sent = 0;
  for (const { id: botId } of listed) {
    if (!live()) break;
    const store = ports.store();
    if (!store) break;
    if (pending.has(botId)) continue;
    pending.add(botId);
    try {
      const marked: { due?: number[]; at?: number } = {};
      try {
        await store.mutate(botId, 'system', (file, at) => {
          // Judged in the bot's own write: stop, Run bots, the bot itself.
          if (!ready(botId)) return { ok: false };
          if (checkbacksOn(file, dayOf(at), dayOf) >= CHECKBACK_WAKES_PER_DAY) return { ok: false };
          const due = file.items.filter((i) => checkbackDue(i, ports.askOpen, at))
            .sort((a, b) => (a.waitingSince ?? 0) - (b.waitingSince ?? 0))
            .slice(0, CHECKBACK_PER_WAKE)
            .map((i) => i.n);
          if (due.length === 0) return { ok: false };
          markCheckedBack(file, due, at);
          marked.due = due;
          marked.at = at;
          return { ok: true };
        }, { grows: false });
      } catch (err) {
        // Not saved: nothing was queued, and the mark is not on disk.
        ports.log?.(`check-back for ${botId} not marked: ${String(err)}`);
        continue;
      }
      const { due, at } = marked;
      if (!due || at === undefined) continue;
      // Saved: judged again (a stop may have come meanwhile), then queued.
      let item: WakeItem | null = null;
      try {
        const now = ready(botId);
        item = now ? now.wakes.enqueue({ botId, workspaceId: now.bot.workspaceId, reason: { kind: 'checkback', items: due }, priority: 2, threadId: dmThreadId(botId) }) : null;
      } catch (err) {
        ports.log?.(`check-back wake for ${botId} not queued: ${String(err)}`);
      }
      if (item) {
        sent += 1;
        continue;
      }
      // Not queued: the mark goes, so a later sweep tries again.
      try {
        await store.mutate(botId, 'system', (file) => ({ ok: undoCheckback(file, due, at) }), { grows: false });
      } catch (err) {
        ports.log?.(`check-back mark of ${botId} not taken back: ${String(err)}`);
      }
    } finally {
      pending.delete(botId);
    }
  }
  return sent;
}

/** The sweep in flight, if any: sweeps never overlap, across a stop and a
 *  new start too. */
let inflight: Promise<unknown> | null = null;

/** Sweep once soon after start, then every CHECKBACK_SWEEP_MS; returns the
 *  stop, after which nothing more is queued. */
export function startCheckbacks(ports: CheckbackPorts): () => void {
  let stopped = false;
  const active = (): boolean => !stopped && ports.active?.() !== false;
  const sweep = () => {
    if (stopped || inflight) return;
    inflight = runCheckbacks({ ...ports, active })
      .catch((err) => ports.log?.(`check-back sweep failed: ${String(err)}`))
      .finally(() => { inflight = null; });
  };
  const first = setTimeout(sweep, 0);
  const every = setInterval(sweep, CHECKBACK_SWEEP_MS);
  first.unref?.();
  every.unref?.();
  return () => { stopped = true; clearTimeout(first); clearInterval(every); };
}
