import { useEffect, useState } from 'react';
import {
  SYSTEM_DAEMON_HOG_BYTES,
  formatMemoryBytes,
  machineHealthFacts,
  machineHealthProcessText,
  machineHealthShown,
  type MachineHealthSnapshot,
} from '../../../shared/machineHealth';
import { useT } from '../../hooks/useT';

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

/**
 * One quiet line under Fleet's summary strip while memory pressure is warning
 * or worse: the state (its dot carries the colour: caution yellow, critical
 * red), swap in use and the biggest holder, and Details for the top three.
 * Nothing at all when the machine is fine.
 */
export function MachineHealthLine({ snapshot }: { snapshot: MachineHealthSnapshot | null }): React.ReactElement | null {
  const t = useT();
  const [open, setOpen] = useState(false);
  if (!snapshot || !machineHealthShown(snapshot.state)) return null;
  const critical = snapshot.state === 'critical';
  const facts = machineHealthFacts(snapshot);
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
        {snapshot.top.length > 0 && (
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
      {open && (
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
