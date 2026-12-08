import { useEffect, useState } from 'react';
import {
  SYSTEM_DAEMON_HOG_BYTES,
  formatMemoryBytes,
  machineHealthFacts,
  machineHealthLeadPane,
  machineHealthProcessText,
  machineHealthShown,
  type MachineHealthSnapshot,
} from '../../../shared/machineHealth';
import type { PaneTreeAction, PaneTreeUsage } from '../../../shared/paneTreeUsage';
import { getWorkspaceLeafPanes, type WorkspacePaneOwner } from '../../../shared/paneUtils';
import { useStore } from '../../stores';
import { useT } from '../../hooks/useT';
import { paneTag } from '../../utils/paneNaming';

/** The latest machine-health sample, kept current by main's pushes. */
export function useMachineHealth(): MachineHealthSnapshot | null {
  const [snapshot, setSnapshot] = useState<MachineHealthSnapshot | null>(null);
  useEffect(() => {
    const api = window.electronAPI?.machineHealth;
    if (!api) return undefined;
    let live = true;
    void api.get().then((s) => { if (live) setSnapshot(s); }).catch(() => { /* best-effort */ });
    const off = api.onUpdate((s) => { if (live) setSnapshot(s); });
    return () => { live = false; off(); };
  }, []);
  return snapshot;
}

/** Where a pane tree's session lives in this window: its tag (the pane's
 *  one-word label, else its coordinate) and the agent in it. */
export type PaneTreeWhere = { tag: string; agent?: string };

export interface PaneTreeRow {
  usage: PaneTreeUsage;
  tag: string;
  agent?: string;
  paused: boolean;
}

/** The Panes block: the three largest trees whose pane is open here, largest first. */
export function paneTreeRows(
  snapshot: MachineHealthSnapshot,
  where: (sessionId: string) => PaneTreeWhere | null,
  paused: Record<string, unknown>,
): PaneTreeRow[] {
  const rows: PaneTreeRow[] = [];
  for (const usage of snapshot.panes?.panes ?? []) {
    if (rows.length === 3) break;
    const at = where(usage.sessionId);
    if (!at) continue;
    rows.push({ usage, tag: at.tag, ...(at.agent ? { agent: at.agent } : {}), paused: paused[usage.sessionId] !== undefined });
  }
  return rows;
}

/** `where` over the open workspaces. */
export function paneTreeWhereIn(
  workspaces: ReadonlyArray<WorkspacePaneOwner & { wsOrdinal?: number }>,
  paneLabel: Record<string, string>,
  surfaceAgent: Record<string, { slug?: string }>,
): (sessionId: string) => PaneTreeWhere | null {
  return (sessionId) => {
    for (const ws of workspaces) {
      const leaf = getWorkspaceLeafPanes(ws).find((l) => l.surfaces.some((s) => s.ptyId === sessionId));
      if (!leaf) continue;
      const label = (paneLabel[leaf.id] ?? leaf.metadata?.label)?.trim();
      const agent = surfaceAgent[sessionId]?.slug;
      return { tag: label && !/\s/.test(label) ? `#${label}` : paneTag(ws, leaf), ...(agent ? { agent } : {}) };
    }
    return null;
  };
}

function PaneTreeRowView({ row, onGoToPane }: { row: PaneTreeRow; onGoToPane: (ptyId: string) => void }) {
  const t = useT();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const { usage } = row;
  const act = async (action: PaneTreeAction) => {
    const api = window.electronAPI?.paneTree;
    if (!api || busy) return;
    setBusy(true);
    setFailed(null);
    const res = await api.act(action, usage.sessionId).catch(() => ({ ok: false as const, code: 'unknown' }));
    setBusy(false);
    setConfirming(false);
    if (!res.ok) setFailed(res.code);
  };
  const link = 'underline underline-offset-2 text-[var(--text-main)] disabled:opacity-50';
  const facts = [formatMemoryBytes(usage.bytes), t('paneTree.proc', { count: usage.count })];
  if (usage.detached > 0) facts.push(t('paneTree.detached', { count: usage.detached }));
  return (
    <li data-fleet-pane-tree={usage.sessionId}>
      <div className="flex items-baseline gap-3 min-w-0">
        <span className="min-w-0 flex-1 truncate font-mono tabular-nums">
          <span className="text-[var(--text-main)]">{row.tag}{row.agent ? ` · ${row.agent}` : ''}</span>
          {' '}{facts.join(' · ')}
          {row.paused && ` · ${t('paneTree.label')}`}
          {usage.unverifiedRoot && ` · ${t('paneTree.unverified')}`}
        </span>
        {confirming ? (
          <>
            <span className="flex-none text-[var(--text-sub)]">{t('paneTree.stopConfirm')}</span>
            <button type="button" className={`flex-none ${link}`} disabled={busy} onClick={() => { void act('stop'); }} data-fleet-pane-tree-action="stop-confirm">
              {t('paneTree.stopConfirmYes')}
            </button>
            <button type="button" className={`flex-none ${link}`} onClick={() => setConfirming(false)} data-fleet-pane-tree-action="cancel">
              {t('paneTree.cancel')}
            </button>
          </>
        ) : (
          <>
            {!usage.unverifiedRoot && (
              <>
                <button type="button" className={`flex-none ${link}`} disabled={busy}
                  onClick={() => { void act(row.paused ? 'resume' : 'pause'); }}
                  data-fleet-pane-tree-action={row.paused ? 'resume' : 'pause'}>
                  {t(row.paused ? 'paneTree.resume' : 'paneTree.pause')}
                </button>
                <button type="button" className={`flex-none ${link}`} disabled={busy} onClick={() => setConfirming(true)} data-fleet-pane-tree-action="stop">
                  {t('paneTree.stopShort')}
                </button>
              </>
            )}
            <button type="button" className={`flex-none ${link}`} onClick={() => onGoToPane(usage.sessionId)} data-fleet-pane-tree-action="go">
              {t('paneTree.goToPane')}
            </button>
          </>
        )}
      </div>
      {failed && <div className="text-[var(--text-sub)]" role="status">{t('paneTree.failed', { code: failed })}</div>}
    </li>
  );
}

/**
 * One quiet line under Fleet's summary strip while memory pressure is warning
 * or worse: the state (its dot carries the colour: caution yellow, critical
 * red), swap in use and the biggest holder — a pane's tree when it holds the
 * most of all — and Details for the panes and process names holding the most.
 * Nothing at all when the machine is fine.
 */
export function MachineHealthLine({ snapshot, onGoToPane }: {
  snapshot: MachineHealthSnapshot | null;
  onGoToPane: (ptyId: string) => void;
}): React.ReactElement | null {
  const t = useT();
  const [open, setOpen] = useState(false);
  const workspaces = useStore((s) => s.workspaces);
  const paneLabel = useStore((s) => s.paneLabel);
  const surfaceAgent = useStore((s) => s.surfaceAgent);
  const paused = useStore((s) => s.paneTreePaused);
  if (!snapshot || !machineHealthShown(snapshot.state)) return null;
  const critical = snapshot.state === 'critical';
  const where = paneTreeWhereIn(workspaces, paneLabel, surfaceAgent);
  const lead = machineHealthLeadPane(snapshot);
  const leadAt = lead ? where(lead.sessionId) : null;
  const facts = machineHealthFacts(snapshot, lead && leadAt
    ? t('fleet.machineHealth.paneFact', { tag: leadAt.tag, size: formatMemoryBytes(lead.bytes), count: lead.count })
    : undefined);
  const rows = paneTreeRows(snapshot, where, paused);
  const topText = snapshot.top.map(machineHealthProcessText).join('\n');
  return (
    <div className="px-5 pb-3 -mt-1 text-[12px] text-[var(--text-sub)]" data-fleet-machine-health={snapshot.state}>
      <div className="flex items-center gap-2 min-w-0" title={`${t('fleet.machineHealth.topHeading')}\n${topText}\n\n${t('fleet.machineHealth.title')}`}>
        <span
          aria-hidden="true"
          className="flex-none w-[7px] h-[7px] rounded-full"
          style={{ background: critical ? 'var(--accent-red)' : 'var(--accent-yellow)' }}
        />
        <span className="truncate tabular-nums">
          {t(critical ? 'fleet.machineHealth.critical' : 'fleet.machineHealth.warning')}
          {facts ? ` · ${facts}` : ''}
        </span>
        {(snapshot.top.length > 0 || rows.length > 0) && (
          <button
            type="button"
            className="flex-none underline underline-offset-2 text-[var(--text-main)]"
            aria-expanded={open}
            onClick={() => setOpen((v) => !v)}
            data-fleet-machine-health-toggle
          >
            {open ? t('fleet.machineHealth.hide') : t('fleet.machineHealth.details')}
          </button>
        )}
      </div>
      {open && rows.length > 0 && (
        <div className="mt-1 pl-[15px]" data-fleet-machine-health-panes>
          <div className="text-[11px] text-[var(--text-muted)]">{t('fleet.machineHealth.panesHeading')}</div>
          <ol className="mt-0.5 space-y-0.5">
            {rows.map((row) => <PaneTreeRowView key={row.usage.sessionId} row={row} onGoToPane={onGoToPane} />)}
          </ol>
        </div>
      )}
      {open && snapshot.top.length > 0 && (
        <div className="mt-1 pl-[15px]" data-fleet-machine-health-top>
          <div className="text-[11px] text-[var(--text-muted)]">{t('fleet.machineHealth.topHeading')}</div>
          <ol className="mt-0.5 space-y-0.5">
            {snapshot.top.map((p) => (
              <li key={p.name} className="tabular-nums">
                <span className="font-mono text-[var(--text-main)]">{machineHealthProcessText(p)}</span>
                {p.systemDaemonHog && <span> · {t('fleet.machineHealth.daemonFlag', { size: formatMemoryBytes(SYSTEM_DAEMON_HOG_BYTES) })}</span>}
              </li>
            ))}
          </ol>
        </div>
      )}
    </div>
  );
}
