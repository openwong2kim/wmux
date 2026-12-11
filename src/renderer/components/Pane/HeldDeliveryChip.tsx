// Pane-header chip for messages main holds until a busy pane can take them
// (shared/heldDelivery). It sits in the tab strip's flow beside the Paused
// and Hand chips: "N held" in --text-sub, no colour (wmux types them on its
// own; nothing waits on the person). The target pane says how many wait to be
// typed there; the pane that sent the task says whom it waits for. A label,
// not a control.
import { useStore } from '../../stores';
import { useT } from '../../hooks/useT';

export default function HeldDeliveryChip({ ptyId, paneId }: {
  ptyId: string | undefined;
  paneId: string;
}) {
  const t = useT();
  const here = useStore((s) => (ptyId ? s.heldDeliveries.reduce((n, c) => (c.ptyId === ptyId ? n + c.count : n), 0) : 0));
  // Held for another pane on a task this pane sent (its task pins this pane as the sender).
  const sent = useStore((s) => {
    let count = 0;
    const names: string[] = [];
    for (const c of s.heldDeliveries) {
      const meta = s.a2aTasks[c.taskId]?.metadata;
      if (!meta || meta.from?.paneId !== paneId || c.ptyId === ptyId) continue;
      count += c.count;
      const name = meta.to?.displayName || meta.to?.name;
      if (name && !names.includes(name)) names.push(name);
    }
    return count > 0 ? `${count}\u0000${names.join(', ')}` : '';
  });
  if (here === 0 && !sent) return null;
  const [sentCount, sentNames] = sent.split('\u0000');
  const count = here > 0 ? here : Number(sentCount);
  const label = t('held.label', { count });
  const title = here > 0
    ? (here === 1 ? t('held.titleHereOne') : t('held.titleHere', { count: here }))
    : t('held.titleSent', { name: sentNames });
  return (
    <span
      data-testid="held-deliveries-chip"
      data-held-side={here > 0 ? 'target' : 'sender'}
      className="shrink min-w-0 overflow-hidden flex items-center px-1 text-[11px] text-[var(--text-sub)] select-none"
      title={title}
      aria-label={`${label}: ${title}`}
      role="img"
    >
      <span className="truncate" aria-hidden="true">{label}</span>
    </span>
  );
}
