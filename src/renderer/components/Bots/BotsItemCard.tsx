// ─── A bot's work item, as one card in its 1:1 (botsItems.ts) ─────────────
//
// The work card's look (DESIGN.md › Bots › Work): a 14px-radius card whose
// only boundary is a `--line` hairline, no fill, colour on the state only.
// First, in 11px muted, "Work item · <state>": a steady muted dot and
// Planned, In progress or Waiting (a held worker's "usage limit until 14:00"
// beside it), the needs-you dot and text, a success check and Done, a
// neutral Cancelled. Then the title, one line under it (what it waits on,
// else the bot's note, two lines at most), and a foot: the pull requests its
// tasks opened (a chip, or "PR #12 · merged" in words), when it last
// changed, and the links — See the question while it waits on a raised
// question, and Open in Work, its detail in the side panel. The card is
// drawn from the item as it stands, so it changes in place.
import type { WorkItemView } from '../../../shared/botWorkItem';
import { FOCUS_RING } from '../focusRing';
import { StateMark, stateClass } from './BotsWorkCard';
import { paneWaitText } from './BotsWorkPanel';
import { clockTime, fullTime } from './botsTimeline';
import { ITEM_MARK, itemCardView, type ItemPr } from './botsItems';
import type { PaneWait } from './botWorkModel';

type T = (key: string, vars?: Record<string, string | number>) => string;

const STATUS_KEY = {
  planned: 'planned', working: 'working', waiting: 'waiting', needs_you: 'needsYou', done: 'done', cancelled: 'cancelled',
} as const;

export interface BotsItemCardProps {
  item: WorkItemView;
  t: T;
  /** The worker's pane wait that holds it, if any. */
  held?: PaneWait;
  /** A pull request's chip (null: none can be drawn; its words show). */
  prChip?: (pr: ItemPr) => React.ReactNode | null;
  /** Opens the item's detail in the Work panel. */
  onOpen: (n: number) => void;
  /** Goes to the question it waits on (absent: no link); `n` is the item,
   *  whose detail opens when the question's card is not read yet. */
  onOpenAsk?: (cardId: string, n: number) => void;
}

export default function BotsItemCard({ item, t, held, prChip, onOpen, onOpenAsk }: BotsItemCardProps): React.ReactElement {
  const view = itemCardView(item, held ?? null);
  const mark = ITEM_MARK[view.status];
  const updated = clockTime(view.lastAt);
  return (
    <div className="wmux-bots-work" data-bots-item={item.n} data-item-status={view.status}>
      <div className="wmux-bots-work-meta">
        <span className="shrink-0">{t('botsPage.itemCard.label')}</span>
        <span aria-hidden="true">·</span>
        <StateMark state={mark} />
        <span data-bots-item-state className={`shrink-0 ${stateClass(mark) ?? ''}`}>{t(`botsPage.items.status.${STATUS_KEY[view.status]}`)}</span>
        {view.held && (
          <>
            <span aria-hidden="true">·</span>
            <span className="min-w-0 truncate" data-bots-item-held={view.held.kind}>{paneWaitText(view.held, t)}</span>
          </>
        )}
      </div>
      <div className="wmux-bots-work-title" data-bots-item-title>{item.title}</div>
      {view.line && <div className="wmux-bots-work-latest" data-bots-item-line>{view.line}</div>}
      <div className="wmux-bots-work-foot wmux-bots-item-foot">
        {view.prs.map((pr) => (
          <span key={`${pr.taskId}:${pr.number}`} className="inline-flex min-w-0 max-w-full items-center gap-1" data-bots-item-pr={pr.number}>
            {(() => {
              const chip = prChip?.(pr);
              // The chip names the PR; its state stays in words beside it.
              return chip
                ? <>{chip}<span data-bots-item-pr-state>{`· ${t(`botsPage.items.pr.${pr.state}`)}`}</span></>
                : <span>{t('botsPage.items.link.pr', { number: pr.number, state: t(`botsPage.items.pr.${pr.state}`) })}</span>;
            })()}
          </span>
        ))}
        {updated && <span className="min-w-0 truncate tabular-nums" title={fullTime(view.lastAt)} data-bots-item-updated>{t('botsPage.itemCard.updated', { time: updated })}</span>}
        <span className="wmux-bots-item-links">
          {view.askCardId && onOpenAsk && (
            <button type="button" data-bots-item-ask onClick={() => onOpenAsk(view.askCardId!, item.n)} className={`wmux-bots-work-link ${FOCUS_RING}`}>
              {t('botsPage.itemCard.toQuestion')}
            </button>
          )}
          <button
            type="button"
            data-bots-item-open={item.n}
            onClick={() => onOpen(item.n)}
            aria-label={t('botsPage.itemCard.openName', { title: item.title })}
            className={`wmux-bots-work-link ${FOCUS_RING}`}
          >
            {t('botsPage.itemCard.open')}
          </button>
        </span>
      </div>
    </div>
  );
}
