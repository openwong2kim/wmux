// Pane-header mark for a Codex pane waiting on its provider (shared/providerWait).
// It sits in the usage-limit chip's place in the tab strip's flow: a muted
// clock and "Waiting (provider)", nothing to click. Codex retries by itself,
// so nothing is offered; it goes when Codex resumes. A usage limit wins.
import { useStore } from '../../stores';
import { useT } from '../../hooks/useT';
import { IconClock } from '../icons';

export default function ProviderWaitChip({ ptyId }: { ptyId: string | undefined }) {
  const t = useT();
  const wait = useStore((s) => (ptyId && !s.usageLimits[ptyId] ? s.providerWaits[ptyId] : undefined));
  if (!wait) return null;
  const label = t('providerWait.waiting');
  const title = wait.message ? `${label}\n${wait.message}` : label;
  return (
    <span
      data-pane-provider-wait={wait.reason}
      className="shrink min-w-0 overflow-hidden flex items-center gap-1 px-1 text-[11px] text-[var(--text-muted)] select-none"
      title={title}
      aria-label={title}
      role="img"
    >
      <span className="shrink-0 flex" aria-hidden="true"><IconClock size={12} /></span>
      <span className="truncate" aria-hidden="true">{label}</span>
    </span>
  );
}
