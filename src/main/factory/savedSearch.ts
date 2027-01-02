// ─── What a bot's search finds besides the chats ───────────────────────────
//
// room_search looks through the bot's own work items as well: open ones, and
// closed ones for as long as `work_item list` tells of them. Every word of the
// query has to be in one item. What the owner cancelled is not found, until
// they open it again.

import type { RoomSearchSaved } from '../../shared/room';
import { withoutMessageLinks, messageLink } from '../../shared/messageLink';
import { WORK_ITEM_LIMITS, isOpenWorkItemStatus, type WorkItem } from '../../shared/botWorkItem';
import { textKnownClean } from './botWorkItems';
import { itemTexts } from './rememberedTexts';
import type { SearchWord } from './roomSearchWords';
import { snippetAt } from './roomWriter';
import { redactStoredSecrets } from './secretRedaction';

/** The most of them one search gives. */
export const SAVED_MAX = 5;

/** `texts`: the whole texts the hit comes from, as they are stored, to ask
 *  where their words are from (savedFrom.ts looks a text up by its hash). */
export interface SavedFound { hit: RoomSearchSaved & { title: string; snippet: string }; texts: string[] }

const itemAt = (i: WorkItem): number => i.closedAt ?? i.updatedAt;

/** The items that hold every word: first those that hold them as typed, the
 *  latest first. `checkback`: the turn is one the item tool fences unknown
 *  words in, so they count as outside here. `cardOf`: the question card of an
 *  ask, where the room still has it. */
export function searchItems(
  items: readonly WorkItem[],
  words: readonly SearchWord[],
  opts: { now: number; checkback: boolean; cardOf: (askId: string) => string | null },
): { found: SavedFound[]; more: boolean } {
  const cutoff = opts.now - WORK_ITEM_LIMITS.closedDays * 86_400_000;
  const all = items.flatMap((i) => {
    if (i.cancelledByOwner || (!isOpenWorkItemStatus(i.status) && itemAt(i) <= cutoff)) return [];
    const title = withoutMessageLinks(redactStoredSecrets(i.title));
    const rest = itemTexts({ ...i, title: undefined }).join('\n');
    const text = rest ? `${title}\n${withoutMessageLinks(redactStoredSecrets(rest))}` : title;
    const lower = text.toLowerCase();
    const places = words.map((w) => w.near(lower));
    if (places.some((at) => at < 0)) return [];
    return [{ item: i, title, text, first: Math.min(...places), typed: words.every((w) => w.typed(lower) >= 0) }];
  }).sort((a, b) => Number(b.typed) - Number(a.typed) || itemAt(b.item) - itemAt(a.item));
  const found = all.slice(0, SAVED_MAX).map(({ item, title, text, first }): SavedFound => {
    const card = item.links.filter((l) => l.kind === 'ask').map((l) => opts.cardOf(l.id)).filter((id) => id !== null).at(-1);
    return {
      hit: {
        from: 'work_item', n: item.n, status: item.status, at: itemAt(item), title, snippet: snippetAt(text, first),
        ...(card ? { link: messageLink(card) } : {}),
        ...(textKnownClean(item) ? {} : opts.checkback ? { outside: true as const } : { unverified: true as const }),
      },
      texts: itemTexts(item),
    };
  });
  return { found, more: all.length > found.length };
}
