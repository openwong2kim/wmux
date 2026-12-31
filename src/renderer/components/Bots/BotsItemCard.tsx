// ─── A bot's work items in its 1:1: one grouped list (botsItems.ts) ───────
//
// Neighbouring items are one GroupCard (DESIGN.md › Bots › Work items in the
// chat): "2 to-dos" with See all (the Work panel), then a row each. A row is
// an icon tile (a success check once done), the title and one line: the state
// (needs-you text while it waits on the owner; Planned goes unsaid when there
// is a note, but is in the accessible name), then what holds it or the bot's
// note. The row opens its detail in the side panel; its tooltip says when it
// last changed. Under it, only when there are any, the pull requests its tasks
// opened (a chip, or "PR #12 · merged" in words) and See the question while it
// waits on a raised one. A row is drawn from the item as it stands, so it
// changes in place.
import type { WorkItemView } from '../../../shared/botWorkItem';
import { FOCUS_RING } from '../focusRing';
import { IconCheck, IconChevron, IconPackage } from '../icons';
import { stateClass } from './BotsWorkCard';
import { GroupCard } from './BotsParts';
import { paneWaitText } from './BotsWorkPanel';
import { clockTime } from './botsTimeline';
import { ITEM_MARK, itemCardView, type ItemPr } from './botsItems';
import type { PaneWait } from './botWorkModel';

type T = (key: string, vars?: Record<string, string | number>) => string;

const STATUS_KEY = {
  planned: 'planned', working: 'working', waiting: 'waiting', needs_you: 'needsYou', done: 'done', cancelled: 'cancelled',
} as const;

interface ItemActions {
  /** A pull request's chip (null: none can be drawn; its words show). */
  prChip?: (pr: ItemPr) => React.ReactNode | null;
  /** Opens the item's detail in the Work panel. */
  onOpen: (n: number) => void;
  /** Goes to the question it waits on (absent: no link); `n` is the item,
   *  whose detail opens when the question's card is not read yet. */
  onOpenAsk?: (cardId: string, n: number) => void;
}

export interface BotsItemCardProps extends ItemActions {
  item: WorkItemView;
  t: T;
  /** The worker's pane wait that holds it, if any. */
  held?: PaneWait;
}

export default function BotsItemCard({ item, t, held, prChip, onOpen, onOpenAsk }: BotsItemCardProps): React.ReactElement {
  const view = itemCardView(item, held ?? null);
  const updated = clockTime(view.lastAt);
  const wait = view.held ? paneWaitText(view.held, t) : null;
  const ask = onOpenAsk && view.askCardId;
  return (
    <div className="wmux-bots-item" data-bots-item={item.n} data-item-status={view.status}>
      <button
        type="button"
        data-bots-item-open={item.n}
        title={[item.title, updated ? t('botsPage.itemCard.updated', { time: updated }) : ''].filter(Boolean).join(' · ')}
        onClick={() => onOpen(item.n)}
        className={`wmux-bots-item-main ${FOCUS_RING}`}
      >
        <span className="wmux-bots-tile" aria-hidden="true">
          {view.status === 'done' ? <span className="inline-flex text-[var(--accent-green)]"><IconCheck size={18} /></span> : <IconPackage size={18} />}
        </span>
        <span className="min-w-0 flex-1">
          <span className="wmux-bots-item-title" data-bots-item-title>{item.title}</span>
          <span className="wmux-bots-item-line">
            <span data-bots-item-state className={view.status === 'planned' && view.line ? 'sr-only' : stateClass(ITEM_MARK[view.status])}>{t(`botsPage.items.status.${STATUS_KEY[view.status]}`)}</span>
            {wait && <>{' '}<span data-bots-item-held={view.held!.kind}>{wait}</span></>}
            {view.line && <>{' '} <span data-bots-item-line>{view.line}</span></>}
          </span>
        </span>
        <IconChevron size={14} />
      </button>
      {(view.prs.length > 0 || ask) && (
        <div className="wmux-bots-item-foot">
          {view.prs.map((pr) => {
            const chip = prChip?.(pr);
            return (
              <span key={`${pr.taskId}:${pr.number}`} className="inline-flex min-w-0 max-w-full items-center gap-1" data-bots-item-pr={pr.number}>
                {/* The chip names the PR; its state stays in words beside it. */}
                {chip
                  ? <>{chip}<span data-bots-item-pr-state>{`· ${t(`botsPage.items.pr.${pr.state}`)}`}</span></>
                  : <span>{t('botsPage.items.link.pr', { number: pr.number, state: t(`botsPage.items.pr.${pr.state}`) })}</span>}
              </span>
            );
          })}
          {ask && (
            <button type="button" data-bots-item-ask onClick={() => onOpenAsk(ask, item.n)} className={`wmux-bots-work-link ${FOCUS_RING}`}>
              {t('botsPage.itemCard.toQuestion')}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** Neighbouring items as one card. */
export function BotsItemList({ items, t, heldOf, onAll, ...actions }: ItemActions & {
  items: readonly WorkItemView[];
  t: T;
  heldOf: (n: number) => PaneWait | undefined;
  /** Opens the Work panel's list. */
  onAll: () => void;
}): React.ReactElement {
  return (
    <GroupCard
      data-bots-items={items.length}
      head={items.length === 1 ? t('botsPage.itemCard.countOne') : t('botsPage.itemCard.count', { count: items.length })}
      action={<button type="button" data-bots-items-all onClick={onAll} className={`wmux-bots-group-action ${FOCUS_RING}`}>{t('botsPage.itemCard.all')}<IconChevron size={12} /></button>}
    >
      {items.map((item) => {
        const held = heldOf(item.n);
        return <BotsItemCard key={item.n} item={item} t={t} {...(held ? { held } : {})} {...actions} />;
      })}
    </GroupCard>
  );
}
