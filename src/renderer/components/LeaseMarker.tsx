// The muted lease word on a sidebar roster row and a Fleet row: `holds sim`,
// `holds sim +1`, or `waits for sim` when the pane holds nothing but waits.
// Plain muted 11px text in the row's metadata slots (DESIGN.md "Agent row"):
// holding a lock is not attention, so it adds no colour. Capped at 45% and
// shrinks before the row title does; past that only the NAME truncates, so the
// state word (holds / waits, in any locale's order) and the `+N` always show.
// Every name is in the tooltip and the row's accessible name.

import type { PaneLeases } from '../stores/slices/leasesSlice';
import { t } from '../i18n';

// Stands in for the name while a label is split around it.
const NAME_MARK = '\uE000';

function labelOf(l: PaneLeases, name: string): string | undefined {
  if (l.holds.length > 0) {
    return l.holds.length === 1
      ? t('lease.holds', { name })
      : t('lease.holdsMore', { name, count: l.holds.length - 1 });
  }
  if (l.waitingFor.length > 0) return t('lease.waits', { name });
  return undefined;
}

/** The visible word, or undefined when the pane holds and waits for nothing. */
export function leaseLabel(l: PaneLeases): string | undefined {
  return labelOf(l, l.holds[0] ?? l.waitingFor[0] ?? '');
}

/** The visible word split around the name, so only the name truncates. */
export function leaseParts(l: PaneLeases): { before: string; name: string; after: string } | undefined {
  const name = l.holds[0] ?? l.waitingFor[0];
  const label = labelOf(l, NAME_MARK);
  if (name === undefined || label === undefined) return undefined;
  const at = label.indexOf(NAME_MARK);
  if (at < 0) return { before: label, name: '', after: '' };
  return { before: label.slice(0, at), name, after: label.slice(at + NAME_MARK.length) };
}

/** The word's parts as flex items: the state word and `+N` never clip. */
export function LeaseWord({ leases }: { leases: PaneLeases }) {
  const parts = leaseParts(leases);
  if (!parts) return null;
  return (
    <>
      {parts.before && <span className="flex-none whitespace-pre">{parts.before}</span>}
      <span className="min-w-0 truncate">{parts.name}</span>
      {parts.after && <span className="flex-none whitespace-pre">{parts.after}</span>}
    </>
  );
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
  if (!leaseLabel(leases)) return null;
  return (
    <>
      {separator && <span className="flex-none text-[11px] text-[var(--text-muted)]">·</span>}
      <span
        className="flex min-w-0 max-w-[45%] flex-initial items-baseline overflow-hidden font-mono text-[11px] text-[var(--text-muted)]"
        title={leaseTitle(leases)}
        data-lease-marker
      >
        <LeaseWord leases={leases} />
      </span>
    </>
  );
}
