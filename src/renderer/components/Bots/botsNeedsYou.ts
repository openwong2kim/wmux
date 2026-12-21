// ─── The Needs you home: what waits on the owner, from every bot (pure) ────
//
// One place at the top of the Bots list gathers what the bots wait on the
// owner for, so nothing has to be hunted for across conversations: each
// bot's waiting cards (its open questions, its live plan and open
// proposals, approvals and access requests), answered right there, and its
// workers waiting on it (on input, or stopped with an error) — the very
// things its row's needs-you count adds, so the home's total, its sections
// and the rail badge are one number. Bots come in the order of their
// newest waiting thing; inside a bot, newest first. BotsChat.tsx's
// BotsNeedsYou draws it.
import type { BotConversation, BotWorker, Conversation } from './botsModel';

export const NEEDS_YOU_ID = 'needs-you';

export interface NeedsYouBot {
  conversation: BotConversation;
  waiting: NonNullable<BotConversation['waiting']>;
  workers: BotWorker[];
  /** Its row's needs-you count: the cards and workers above. */
  count: number;
}

export interface NeedsYouHome {
  bots: NeedsYouBot[];
  /** Everything waiting, as the rail and list badges count it. */
  total: number;
}

/** The home from the conversations the list holds. Every bot whose row
 *  counts something has a section, even one whose cards are not read here
 *  yet (its section leads to its chat). Pure. */
export function needsYouHome(conversations: readonly Conversation[]): NeedsYouHome {
  const bots: NeedsYouBot[] = [];
  for (const c of conversations) {
    if (c.kind !== 'bot' || c.removed || c.needsYou <= 0) continue;
    bots.push({ conversation: c, waiting: c.waiting ?? [], workers: c.waitingWorkers ?? [], count: c.needsYou });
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
