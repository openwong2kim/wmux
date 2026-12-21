// ─── The Needs you home: what waits on the owner, from every bot (pure) ────
//
// One place at the top of the Bots list gathers what the bots wait on the
// owner for, so nothing has to be hunted for across conversations: each
// bot's waiting cards (its open questions, its live plan and open
// proposals, approvals and access requests), answered right there, and its
// workers waiting on input. Bots come in the order of their newest waiting
// thing; inside a bot, newest first. The summary line says how many things
// wait and from whom. BotsChat.tsx's BotsNeedsYou draws it.
import type { BotConversation, BotTreeRow, Conversation } from './botsModel';

export const NEEDS_YOU_ID = 'needs-you';

export interface NeedsYouBot {
  conversation: BotConversation;
  waiting: NonNullable<BotConversation['waiting']>;
  /** Its workers waiting on the owner that no open question of its asks
   *  about (by task). */
  workers: BotTreeRow[];
  /** What the row counts (the list badge's own number). */
  count: number;
}

export interface NeedsYouHome {
  bots: NeedsYouBot[];
  /** Everything waiting, as the rail and list badges count it. */
  total: number;
}

/** The home from the conversations the list holds. Pure. */
export function needsYouHome(conversations: readonly Conversation[]): NeedsYouHome {
  const bots: NeedsYouBot[] = [];
  for (const c of conversations) {
    if (c.kind !== 'bot' || c.removed || c.needsYou <= 0) continue;
    const waiting = c.waiting ?? [];
    const asked = new Set(waiting.map((w) => w.card.refs?.taskId).filter((id): id is string => !!id));
    const workers = c.tree.filter((r) => (r.state === 'needsYou' || r.state === 'error') && !(r.taskId && asked.has(r.taskId)));
    if (waiting.length === 0 && workers.length === 0) continue;
    bots.push({ conversation: c, waiting, workers, count: c.needsYou });
  }
  const newest = (b: NeedsYouBot): number => b.waiting[0]?.card.at ?? 0;
  bots.sort((a, b) => newest(b) - newest(a) || a.conversation.id.localeCompare(b.conversation.id));
  return { bots, total: bots.reduce((n, b) => n + b.count, 0) };
}

type T = (key: string, vars?: Record<string, string | number>) => string;

/** The home's one summary line: how many things wait, and from whom (up to
 *  three names, then "N more"). Pure. */
export function needsYouSummary(home: NeedsYouHome, nameOf: (c: BotConversation) => string, t: T): string {
  if (home.total === 0) return t('botsPage.needsYou.none');
  const names = home.bots.map((b) => nameOf(b.conversation));
  const shown = names.slice(0, 3).join(', ');
  const from = names.length > 3 ? t('botsPage.needsYou.fromMore', { names: shown, count: names.length - 3 }) : shown;
  return home.total === 1
    ? t('botsPage.needsYou.summaryOne', { from })
    : t('botsPage.needsYou.summary', { count: home.total, from });
}
