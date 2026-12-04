import { useEffect, useState } from 'react';
import type { IdleRiseList, IdleRiseRecord } from '../../../shared/idleRise';
import { useT } from '../../hooks/useT';
import { getLocale } from '../../i18n';

/** A rise older than this is no longer shown on the row (it stays on disk). */
export const IDLE_RISE_SHOWN_MS = 7 * 24 * 60 * 60 * 1000;

type ShownRecord = IdleRiseRecord & { report: string };

/** Every account's idle rises, listed again whenever main says they changed. */
export function useIdleRises(): IdleRiseList['records'] {
  const [records, setRecords] = useState<IdleRiseList['records']>({});
  useEffect(() => {
    const api = window.electronAPI?.accounts;
    if (!api?.idleRiseList) return;
    let live = true;
    const load = () => {
      void api.idleRiseList().then((list) => { if (live) setRecords(list.records); }).catch(() => { /* best-effort */ });
    };
    load();
    const off = api.onIdleRiseUpdate?.(load);
    return () => { live = false; off?.(); };
  }, []);
  return records;
}

/** The newest rise still worth showing, or null. */
export function latestIdleRise(list: readonly ShownRecord[] | undefined, nowMs: number): ShownRecord | null {
  const r = list?.[0];
  return r && nowMs - r.to <= IDLE_RISE_SHOWN_MS ? r : null;
}

/** "02:10–04:40", with the day in front when the span did not end today. */
export function idleRiseSpan(from: number, to: number, nowMs: number, locale?: string): string {
  const time = (ms: number) => new Date(ms).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
  const day = (ms: number) => new Date(ms).toLocaleDateString(locale, { month: 'short', day: 'numeric' });
  const sameDay = (a: number, b: number) => new Date(a).toDateString() === new Date(b).toDateString();
  const start = sameDay(from, nowMs) ? time(from) : `${day(from)} ${time(from)}`;
  const end = sameDay(from, to) ? time(to) : `${day(to)} ${time(to)}`;
  return `${start}–${end}`;
}

/**
 * One quiet, factual line under an account's name: its usage rose while no
 * wmux agent was working, and Copy details for a bug report. No colour: it is
 * a record, not a warning, and it never guesses what used it.
 */
export function IdleRiseLine({ records, prefix }: { records: readonly ShownRecord[] | undefined; prefix?: string }): React.ReactElement | null {
  const t = useT();
  /** The report last copied: "Copied" shows only while that report is the one on the row. */
  const [copied, setCopied] = useState<string | null>(null);
  const now = Date.now();
  const r = latestIdleRise(records, now);
  if (!r) return null;
  const text = t('accounts.idleRiseLine', { window: r.window, points: r.points, span: idleRiseSpan(r.from, r.to, now, getLocale()) });
  return (
    <span className="text-[11px] text-[var(--text-sub)] tabular-nums" title={t('accounts.idleRiseTitle')} data-account-idle-rise={r.account}>
      {prefix ? `${prefix}: ` : ''}{text}
      {' · '}
      <button
        type="button"
        className="underline underline-offset-2 text-[var(--text-main)] hover:text-[var(--text-main)]"
        onClick={() => {
          const report = r.report;
          void navigator.clipboard.writeText(report).then(() => setCopied(report)).catch(() => setCopied(null));
        }}
        data-account-idle-rise-copy={r.account}
      >
        {copied === r.report ? t('accounts.idleRiseCopied') : t('accounts.idleRiseCopy')}
      </button>
    </span>
  );
}
