// ─── What the owner is told of a watched page (pageWatch.ts) ───────────────
//
// A card in the 1:1 with the bot, written by main: no bot is woken for it. The
// ones about the first look and about what the bot did not tell show lines of the page, which are somebody else's
// words: they stand fenced, and the card's mark makes a conversation that reads
// it count as having read outside text. The notices are worded for the desktop
// in roomFormat.ts.

import type { BotRoutine, PAGE_FIRSTS, PAGE_UNTOLD, RoutinePageStuck, RoutinePageTrouble } from '../../shared/botRoutine';
import { withoutHiddenText } from '../../shared/botTextScan';
import { PAGE_ADDED, PAGE_NOTHING, ROOM_LIMITS, dmThreadId, isNothingNotice, nothingWords, type CardRoutineRun, type RoomCard } from '../../shared/room';
import type { PageChangeShown, PageLines, PageTold } from './pageWatch';
import type { RoomWriter } from './roomWriter';
import { fenceData } from './wakePrompt';

export const PAGE_WHY: Readonly<Record<RoutinePageTrouble, string>> = {
  elsewhere: 'It leads to another site now. Give the routine the new address if it is the right one.',
  redirects: 'It leads from one address to the next without an end.',
  sign_in: 'It asks for a sign-in, and wmux opens it without one.',
  missing: 'There is no page at this address.',
  status: 'The site answers with an error.',
  not_text: 'It is no page of text.',
  timeout: 'The site did not answer in time.',
  private: 'The address is in a private network, which wmux does not open.',
  unreachable: 'The site cannot be reached.',
  scripts: 'Its words come from scripts, which only a browser runs. So there is nothing to compare.',
  no_part: 'The phrase the watched part begins with is not on it.',
  replaced: 'Another page stands at this address. Delete the routine and make it anew if the new page is the right one.',
  long: 'It is too long to see whether a word is gone from it. Name a part of the page instead.',
  address: 'Its address holds a saved key, or wmux does not open such an address.',
  kept: 'What is remembered of it here cannot be read.',
  newer: 'What is remembered of it is from a newer wmux. This one does not write over it.',
};

export const PAGE_STUCK_WHY: Readonly<Record<RoutinePageStuck, string>> = {
  save: 'wmux could not save what it found, several times in a row. Look for free space on the disk; it tries on by itself.',
  queue: "The bot's queue did not take what is new, several times in a row. It may be full of other work; wmux tries on by itself.",
  cards: 'The cards of this workspace could not be read or written, several times in a row, so wmux cannot tell what you were told. Look for free space on the disk; it tries on by itself.',
  other: 'Something went wrong, several times in a row; the wmux log says what. It tries on by itself.',
};
/** Above the lines of a change the bot did not tell. */
export const PAGE_UNTOLD_WHY: Readonly<Record<(typeof PAGE_UNTOLD)[number], string>> = {
  stopped: 'You stopped the bot before it told you.',
  silent: 'The bot was woken for it twice and told you nothing.',
};
export const PAGE_CHANGED = { all: 'What changed on the page:', more: 'What changed on the page, with {count} more lines not shown:', pushed: 'A line with \u2193 is no longer in the section wmux looks at; it may still be on the page.' } as const;

type First = (typeof PAGE_FIRSTS)[number];
/** What the first look found, as its card's `what`. */
export const PAGE_FIRST: Readonly<Record<First, string>> = {
  lines: '{count} lines are remembered. The bot is woken when a new one comes. Some of them:',
  part: 'The part is remembered as it stands below. The bot is woken when it changes.',
  comes: '"{word}" is not on it now. The bot is woken when it comes.',
  comesThere: '"{word}" is on it already. The bot is woken only once it has gone and comes again.',
  goes: '"{word}" is on it now. The bot is woken when it is gone.',
  goesMissing: '"{word}" is not on it, so it cannot go. Check the word; the bot is woken once it has come and is gone again.',
};
export const PAGE_FIRST_CUT = 'The page is long: only its first part is read.';

function firstOf(r: BotRoutine, word: boolean | undefined): First {
  if (r.schedule.kind !== 'page' || word === undefined) return r.schedule.kind === 'page' && r.schedule.part !== undefined ? 'part' : 'lines';
  return r.schedule.gone ? (word ? 'goes' : 'goesMissing') : word ? 'comesThere' : 'comes';
}

/** Told apart from other troubles, and so also beside one (pageWatch.ts). */
const LASTING: ReadonlySet<RoutinePageTrouble> = new Set(['long', 'replaced']);

/** What changed, as a card of wmux shows it: its sentence, and the page's lines
 *  as data. */
function changedLines(url: string | undefined, { some, more, pushed }: PageLines): string {
  return `${pushed ? `${PAGE_CHANGED.pushed} ` : ''}${more ? PAGE_CHANGED.more.replace('{count}', String(more)) : PAGE_CHANGED.all}\n\n${fenceData([...(url === undefined ? [] : [url]), '', ...some].join('\n'), '', ROOM_LIMITS.CARD_BODY_MAX)}`;
}

type Marks = Pick<Parameters<RoomWriter['post']>[0], 'marks' | 'origin'>;
type QuietBot = { workspaceId: string; botId: string };

/** Lines of changes with nothing for the owner that a routine's page lists. */
const NOTHING_LISTED = 10;

/** The bot looked at a change and found nothing for the owner (room_post
 *  `nothing`): wmux's own quiet notice, one for the run, with the bot's line and,
 *  as the page may have talked it into that, what changed. It carries the run's
 *  key, so the change is told. Null: no run of a page. */
export function tellNothing(writer: Pick<RoomWriter, 'post'>, bot: QuietBot, run: CardRoutineRun | null | undefined, line: string, change: PageChangeShown, marks?: Marks): ReturnType<RoomWriter['post']> | null {
  if (!run) return null;
  // One line, so that the block ends before the first empty one (nothingWords).
  const words = withoutHiddenText(line).replace(/\s+/g, ' ').trim();
  return quietly(writer, bot, run, 'nothing', {
    title: `Nothing for you: ${run.title}`,
    body: `${fenceData(words, '')}\n\n${changedLines(change.url, change)}`,
    notice: { code: PAGE_NOTHING, args: { routine: run.title, more: change.more ?? 0, ...(change.pushed ? { pushed: 1 } : {}) } },
  }, marks);
}

/** What a notice's line shows of the words, and the room their block takes. */
const ADDED = { LINE: 80, FENCE: 200 } as const;

/** The words a run ended with after its report or its `nothing`: a quiet line
 *  under it, as most are only "Done", and some may be the news. */
export function tellAdded(writer: Pick<RoomWriter, 'post'>, bot: QuietBot, run: CardRoutineRun | null | undefined, words: string, marks?: Marks): ReturnType<RoomWriter['post']> | null {
  if (!run) return null;
  const all = withoutHiddenText(words).trim();
  const line = all.replace(/\s+/g, ' ');
  return quietly(writer, bot, run, 'added', {
    title: `The bot added: ${run.title}`,
    body: fenceData(all, '', ROOM_LIMITS.CARD_BODY_MAX - ADDED.FENCE),
    notice: { code: PAGE_ADDED, args: { routine: run.title, line: line.length > ADDED.LINE ? `${line.slice(0, ADDED.LINE - 1)}…` : line } },
  }, marks);
}

function quietly(writer: Pick<RoomWriter, 'post'>, bot: QuietBot, run: CardRoutineRun, what: 'nothing' | 'added', said: Pick<RoomCard, 'title' | 'body' | 'notice'>, marks?: Marks): ReturnType<RoomWriter['post']> | null {
  if (run.dueAt === undefined) return null;
  return writer.post({
    workspaceId: bot.workspaceId,
    threadId: dmThreadId(bot.botId),
    kind: 'status',
    actor: { kind: 'system' },
    ...said,
    refs: { routineId: run.routineId, botId: bot.botId },
    ...marks,
    routineRun: run,
    clientPostId: `page:${run.routineId}:${what}:${run.dueAt}`,
  });
}

/** What the routine's page lists of them, newest first. */
export function nothingLines(writer: Pick<RoomWriter, 'ownerCards'> | null, r: Pick<BotRoutine, 'id' | 'workspaceId'>): { at: number; line: string }[] {
  const cards = writer?.ownerCards(r.workspaceId, (c) => isNothingNotice(c) && c.routineRun?.routineId === r.id).cards ?? [];
  return cards.slice(-NOTHING_LISTED).reverse().map((c) => ({ at: c.at, line: nothingWords(c).split('\n').slice(1, -1).join(' ') }));
}

/** Throws when the card was not written: it is told again later. */
export function tellOfPage(writer: Pick<RoomWriter, 'post'> | null, r: BotRoutine, bot: string, what: PageTold): void {
  if (!writer) throw new Error('the rooms are not up');
  const routine = r.title;
  const said = ((): Pick<RoomCard, 'title' | 'body' | 'notice'> => {
    switch (what.kind) {
      case 'unreadable': return { title: `The page cannot be read: ${routine}`, body: PAGE_WHY[what.why], notice: { code: 'page.unreadable', args: { routine, why: what.why } } };
      case 'busy': return { title: `The page changes often: ${routine}`, body: 'It woke the bot often enough for today. What else is new is kept and told with the next wake. Name a part of the page or a word to hear of less.', notice: { code: 'page.busy', args: { routine } } };
      case 'bot_busy': return { title: `The pages of ${bot} change often`, body: 'Together they woke the bot often enough for today. What else is new is kept and told with the next wakes.', notice: { code: 'page.busyAll', args: { bot } } };
      case 'anew': return { title: `The page is watched from now on: ${routine}`, body: 'What was remembered of it was lost. What changed on it before now is not told.', notice: { code: 'page.anew', args: { routine } } };
      case 'stuck': return { title: `The page is not watched now: ${routine}`, body: PAGE_STUCK_WHY[what.why], notice: { code: 'page.stuck', args: { routine, why: what.why } } };
      case 'untold': return {
        title: `Not told by the bot: ${routine}`,
        body: `${PAGE_UNTOLD_WHY[what.why]} ${changedLines(r.schedule.kind === 'page' ? r.schedule.url : undefined, what)}`,
        notice: { code: 'page.untold', args: { routine, why: what.why, more: what.more ?? 0, ...(what.pushed ? { pushed: 1 } : {}) } },
      };
      case 'first': {
        const first = firstOf(r, what.word);
        const word = r.schedule.kind === 'page' ? r.schedule.word ?? '' : '';
        const line = PAGE_FIRST[first].replace('{count}', String(what.count)).replace('{word}', () => word);
        return {
          title: `The page is watched: ${routine}`,
          body: `${line}${what.cut ? ` ${PAGE_FIRST_CUT}` : ''}${what.some.length > 0 ? `\n\n${fenceData(what.some.join('\n'), '')}` : ''}`,
          notice: { code: 'page.first', args: { routine, what: first, count: what.count, word, cut: what.cut ? 1 : 0 } },
        };
      }
    }
  })();
  const res = writer.post({
    workspaceId: r.workspaceId,
    threadId: dmThreadId(r.botId),
    kind: 'status',
    actor: { kind: 'system' },
    ...said,
    refs: { routineId: r.id, botId: r.botId },
    ...(what.kind === 'first' || what.kind === 'untold' ? { marks: { botId: r.botId, conversation: `page:${r.id}`, tainted: true as const } } : {}),
    // The same card again after a quit is no second one.
    clientPostId: `page:${r.id}:${what.kind}${what.kind === 'unreadable' && LASTING.has(what.why) ? `:${what.why}` : ''}:${what.at}`,
  });
  if (!res.ok) throw new Error(res.message);
}
