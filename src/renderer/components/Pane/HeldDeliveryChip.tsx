// Pane-header chip for messages main holds until a busy pane can take them
// (shared/heldDelivery). It sits in the tab strip's flow beside the Paused
// and Hand chips: "N held" in --text-sub, no colour (wmux types them on its
// own; nothing waits on the person). The target pane says how many wait to be
// typed there; the pane that sent the task says whom it waits for. While text
// wmux pasted sits unsubmitted in the pane's input box (a message or a
// notice), the chip says that one Enter sends it. A label, not a control.
import { useStore } from '../../stores';
import { useT } from '../../hooks/useT';
import { findSurfaceByPtyId } from '../../utils/paneTraversal';

export default function HeldDeliveryChip({ ptyId, paneId, surfaceId }: {
  ptyId: string | undefined;
  paneId: string;
  /** The tab the strip shows: the sender side shows on the tab that sent. */
  surfaceId?: string;
}) {
  const t = useT();
  const here = useStore((s) => (ptyId ? s.heldDeliveries.reduce((n, c) => (c.ptyId === ptyId ? n + c.count : n), 0) : 0));
  const inBox = useStore((s) => !!ptyId && s.heldDeliveries.some((c) => c.ptyId === ptyId && c.inBox === true));
  // Held for the task's other side on a task this pane sent: main's held
  // list names each task's sender pane (from the task row, kept across an
  // app restart). A held entry on this pane itself is not the other side.
  const sent = useStore((s) => {
    let count = 0;
    let unnamed = false;
    const names: string[] = [];
    for (const c of s.heldDeliveries) {
      if (c.fromPaneId !== paneId || (c.fromSurfaceId && c.fromSurfaceId !== surfaceId)) continue;
      let heldPane: string | undefined;
      for (const ws of s.workspaces) {
        heldPane = findSurfaceByPtyId(ws.rootPane, c.ptyId)?.paneId;
        if (heldPane) break;
      }
      if (heldPane === paneId || c.ptyId === ptyId) continue;
      count += c.count;
      if (!c.toName) unnamed = true;
      else if (!names.includes(c.toName)) names.push(c.toName);
    }
    return count > 0 ? `${count}\u0000${unnamed ? '' : names.join(', ')}` : '';
  });
  if (here === 0 && !sent) return null;
  const [sentCount, sentNames] = sent ? sent.split('\u0000') : ['0', ''];
  const out = Number(sentCount);
  // Both waits show when the tab has both: "2 held · 1 sent".
  const label = inBox
    ? t('held.labelInBox')
    : here > 0 && out > 0
    ? t('held.labelBoth', { count: here, sent: out })
    : t('held.label', { count: here > 0 ? here : out });
  const hereTitle = inBox ? t('held.titleInBox') : here === 1 ? t('held.titleHereOne') : t('held.titleHere', { count: here });
  const sentTitle = sentNames ? t('held.titleSent', { name: sentNames }) : t('held.titleSentUnnamed');
  const title = here > 0 && out > 0 ? `${hereTitle} ${sentTitle}` : here > 0 ? hereTitle : sentTitle;
  return (
    <span
      data-testid="held-deliveries-chip"
      data-held-side={here > 0 && out > 0 ? 'both' : here > 0 ? 'target' : 'sender'}
      className="shrink min-w-0 overflow-hidden flex items-center px-1 text-[11px] text-[var(--text-sub)] select-none"
      title={title}
      aria-label={`${label}: ${title}`}
      role="img"
    >
      <span className="truncate" aria-hidden="true">{label}</span>
    </span>
  );
}
