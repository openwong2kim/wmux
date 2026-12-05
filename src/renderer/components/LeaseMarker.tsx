// The muted lease word on a sidebar roster row and a Fleet row: `holds sim`,
// `holds sim +1`, or `waits for sim` when the pane holds nothing but waits.
// Plain muted 11px text in the row's metadata slots (DESIGN.md "Agent row"):
// holding a lock is not attention, so it adds no colour. Capped like the agent
// kind's slot (45% here, for the longer `holds …`); past the cap it truncates.
// Every name is in the tooltip and the row's accessible name.

import type { PaneLeases } from '../stores/slices/leasesSlice';
import { t } from '../i18n';

/** The visible word, or undefined when the pane holds and waits for nothing. */
export function leaseLabel(l: PaneLeases): string | undefined {
  if (l.holds.length > 0) {
    return l.holds.length === 1
      ? t('lease.holds', { name: l.holds[0] })
      : t('lease.holdsMore', { name: l.holds[0], count: l.holds.length - 1 });
  }
  if (l.waitingFor.length > 0) return t('lease.waits', { name: l.waitingFor[0] });
  return undefined;
}

/** Every name, for the tooltip and the accessible name. */
export function leaseTitle(l: PaneLeases): string | undefined {
  const parts = [
    l.holds.length > 0 ? t('lease.holdsAll', { names: l.holds.join(', ') }) : undefined,
    l.waitingFor.length > 0 ? t('lease.waitsAll', { names: l.waitingFor.join(', ') }) : undefined,
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(' · ') : undefined;
}

export function LeaseMarker({ leases, separator = true }: { leases: PaneLeases; separator?: boolean }) {
  const label = leaseLabel(leases);
  if (!label) return null;
  return (
    <>
      {separator && <span className="flex-none text-[11px] text-[var(--text-muted)]">·</span>}
      <span
        className="min-w-0 max-w-[45%] flex-none truncate font-mono text-[11px] text-[var(--text-muted)]"
        title={leaseTitle(leases)}
        data-lease-marker
      >
        {label}
      </span>
    </>
  );
}
