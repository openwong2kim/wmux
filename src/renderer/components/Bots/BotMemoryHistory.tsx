// Adapted from stablyai/orca@0d01757c8 (src/renderer/src/components/settings/bots/BotMemoryHistory.tsx, src/shared/bots/bot-memory-history-copy.ts), MIT
//
// ─── One store's history, and the owner's Undo of one change ───────────────
//
// The dialog the History of each list in the Memory row opens (shared/botMemory.ts
// MemoryHistoryRowView, through `electronAPI.factory.memory.history` and
// `.historyUndo`): the changes to that list in the last 30 days,
// newest first under day labels, each one what changed, who and when, then
// the notes it added and removed as words (no colour). The owner selects a
// row, then the footer's secondary "Undo this change"; a row that cannot be
// undone says why once selected, and Undo stays off. Done is the primary,
// with focus on it, so Undo is never one key away.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import Dialog, { DialogBody, DialogFooter, DialogHeader } from '../ui/Dialog';
import Button from '../ui/Button';
import { FOCUS_RING } from '../focusRing';
import { getFactoryBotPort } from '../Room/factoryPorts';
import { getLocale } from '../../i18n';
import type { MemoryHistoryResult, MemoryHistoryRequest, MemoryHistoryRowView, MemoryHistoryUndoRequest, MemoryHistoryUndoResult, MemoryTarget } from '../../../shared/botMemory';

type T = (key: string, vars?: Record<string, string | number>) => string;

export interface BotMemoryHistoryPort {
  readonly available: boolean;
  history(req: MemoryHistoryRequest): Promise<MemoryHistoryResult>;
  historyUndo(req: MemoryHistoryUndoRequest): Promise<MemoryHistoryUndoResult>;
}

const UNAVAILABLE = { ok: false as const, error: 'The history is not available in this build.' };

function bridgePort(): BotMemoryHistoryPort {
  const api = (globalThis as { electronAPI?: { factory?: { memory?: Partial<BotMemoryHistoryPort> } } }).electronAPI;
  const b = api?.factory?.memory;
  return {
    available: !!b?.history && !!b.historyUndo,
    history: (req) => b?.history?.(req) ?? Promise.resolve(UNAVAILABLE),
    historyUndo: (req) => b?.historyUndo?.(req) ?? Promise.resolve(UNAVAILABLE),
  };
}

let port: BotMemoryHistoryPort | null = null;

export function getBotMemoryHistoryPort(): BotMemoryHistoryPort {
  port ??= bridgePort();
  return port;
}

/** Tests, or a host that wires it another way. */
export function setBotMemoryHistoryPort(next: BotMemoryHistoryPort | null): void {
  port = next;
}

/** The day a change is listed under. Yesterday starts at the previous local
 *  midnight, never 24 hours back, so a clock change keeps calendar days. */
export function dayLabel(t: T, at: number, now: Date): string {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).getTime();
  if (at >= today) return t('bots.memoryHistory.today');
  if (at >= yesterday) return t('bots.memoryHistory.yesterday');
  return new Date(at).toLocaleDateString(getLocale(), { month: 'short', day: 'numeric' });
}

function clock(at: number): string {
  return new Date(at).toLocaleTimeString(getLocale(), { hour: 'numeric', minute: '2-digit' });
}

/** What changed, in a few words. */
export function historySummary(t: T, r: MemoryHistoryRowView): string {
  const added = r.added.length + (r.addedCount ?? 0);
  const removed = r.removed.length + (r.removedCount ?? 0);
  if (r.kind === 'tidy') return t('bots.memoryHistory.tidied', { count: added + removed + r.unresolved });
  if (r.kind === 'undo') return t('bots.memoryHistory.undid');
  // A note whose text is no longer kept could be on either side: the
  // specific words could misname the change, so it is counted instead.
  if (r.unresolved > 0) return t('bots.memoryHistory.changedMany', { count: added + removed + r.unresolved });
  if (added === 1 && removed === 1) return t('bots.memoryHistory.replaced');
  if (added > 0 && removed > 0) return t('bots.memoryHistory.changedMany', { count: added + removed });
  if (added > 0) return added === 1 ? t('bots.memoryHistory.added') : t('bots.memoryHistory.addedMany', { count: added });
  if (removed > 0) return removed === 1 ? t('bots.memoryHistory.removed') : t('bots.memoryHistory.removedMany', { count: removed });
  return t('bots.memoryHistory.changedMany', { count: r.unresolved });
}

/** Who made it. */
function historyAuthor(t: T, r: MemoryHistoryRowView): string {
  switch (r.kind) {
    case 'bot': return t('bots.memoryHistory.byBot');
    case 'owner-words': return t('bots.memoryHistory.byOwnerWords');
    case 'card': return t('bots.memoryHistory.byCard');
    case 'owner': return t('bots.memoryHistory.byOwner');
    case 'tidy': return t('bots.memoryHistory.byTidy');
    case 'undo': return t('bots.memoryHistory.byUndo');
  }
}

function Notes({ label, notes }: { label: string; notes: readonly string[] }): ReactElement | null {
  if (notes.length === 0) return null;
  return (
    <>
      <span className="text-[11px] text-[var(--text-muted)]">{label}</span>
      {notes.map((text, k) => (
        <span key={k} className="whitespace-pre-wrap break-words text-[12px] leading-snug text-[var(--text-sub)]">{text}</span>
      ))}
    </>
  );
}

function Row({ row, selected, first, t, onSelect }: { row: MemoryHistoryRowView; selected: boolean; first: boolean; t: T; onSelect: () => void }): ReactElement {
  const hidden = (row.addedCount ?? 0) + (row.removedCount ?? 0) + row.unresolved;
  return (
    <li className={first ? '' : 'border-t border-[var(--line)]'}>
      <button
        type="button"
        aria-pressed={selected}
        data-testid={`bot-memory-history-row-${row.id}`}
        data-kind={row.kind}
        onClick={onSelect}
        className={`flex w-full flex-col gap-1 px-3 py-2 text-left ${selected ? 'bg-[var(--selection)]' : 'hover:bg-[var(--hover-fill)]'} ${FOCUS_RING}`}
      >
        <span className="text-[13px] text-[var(--text-main)]">{historySummary(t, row)}</span>
        <span className="text-[11px] text-[var(--text-muted)]">{`${historyAuthor(t, row)} · ${clock(row.at)}`}</span>
        <Notes label={t('bots.memoryHistory.addedLabel')} notes={row.added} />
        <Notes label={t('bots.memoryHistory.removedLabel')} notes={row.removed} />
        {hidden > 0 && <span className="text-[11px] text-[var(--text-muted)]">{t('bots.memoryHistory.notShown', { count: hidden })}</span>}
        {selected && !row.undoable && row.why && (
          <span data-testid="bot-memory-history-why" className="text-[11px] text-[var(--text-muted)]">{t(`bots.memoryHistory.why.${row.why}`)}</span>
        )}
      </button>
    </li>
  );
}

/** Rows grouped under their day, keeping their order (newest first). */
function byDay(t: T, rows: readonly MemoryHistoryRowView[], now: Date): Array<{ label: string; rows: MemoryHistoryRowView[] }> {
  const out: Array<{ label: string; rows: MemoryHistoryRowView[] }> = [];
  for (const r of rows) {
    const label = dayLabel(t, r.at, now);
    const last = out[out.length - 1];
    if (last?.label === label) last.rows.push(r);
    else out.push({ label, rows: [r] });
  }
  return out;
}

/** The History dialog of one list (`target`, named `list`), read when it opens and again on
 *  every bot event. */
export function BotMemoryHistory({ botId, target, list, t, onClose, port: p = getBotMemoryHistoryPort() }: { botId: string; target: MemoryTarget; list: string; t: T; onClose: () => void; port?: BotMemoryHistoryPort }): ReactElement {
  const doneRef = useRef<HTMLButtonElement>(null);
  const [rows, setRows] = useState<MemoryHistoryRowView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [result, setResult] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const reload = useCallback(() => {
    p.history({ botId, target }).then((r) => {
      if (r.ok) {
        setRows(r.rows);
        setError(null);
      } else setError(r.error);
    }, () => setError(t('bots.memoryHistory.failed')));
  }, [p, botId, target, t]);
  useEffect(() => {
    reload();
    return getFactoryBotPort().subscribe(reload);
  }, [reload]);
  const row = rows?.find((r) => r.id === selected) ?? null;
  const undo = () => {
    if (!row?.undoable || busy) return;
    setBusy(true);
    setResult(null);
    void p.historyUndo({ botId, target, id: row.id }).then((r) => {
      setResult(t(r.ok ? 'bots.memoryHistory.undone' : r.why ? `bots.memoryHistory.why.${r.why}` : 'bots.memoryHistory.failed'));
      if (r.ok) setSelected(null);
      reload();
    }, () => setResult(t('bots.memoryHistory.failed'))).finally(() => setBusy(false));
  };
  const now = new Date();
  return (
    <Dialog width={520} onClose={onClose} initialFocusRef={doneRef} data-testid="bot-memory-history">
      <DialogHeader title={t('bots.memoryHistory.title')} description={t('bots.memoryHistory.subtitle', { list })} />
      <DialogBody>
        <div className="flex flex-col gap-3">
          {rows && rows.length === 0 && <p data-testid="bot-memory-history-empty" className="m-0 text-[13px] text-[var(--text-muted)]">{t('bots.memoryHistory.empty')}</p>}
          {rows && byDay(t, rows, now).map((day) => (
            <div key={day.label} className="flex flex-col gap-1.5">
              <span className="text-[11px] text-[var(--text-muted)]">{day.label}</span>
              <ul className="m-0 list-none overflow-hidden rounded-[12px] border border-[var(--line)] p-0">
                {day.rows.map((r, i) => (
                  <Row key={r.id} row={r} first={i === 0} selected={r.id === selected} t={t} onSelect={() => { setSelected(r.id === selected ? null : r.id); setResult(null); }} />
                ))}
              </ul>
            </div>
          ))}
          {error && <p role="alert" className="m-0 text-[12px] text-[var(--text-sub)]">{error}</p>}
          {result && <p role="status" data-testid="bot-memory-history-result" className="m-0 text-[12px] text-[var(--text-sub)]">{result}</p>}
        </div>
      </DialogBody>
      <DialogFooter>
        <Button size="md" variant="secondary" data-testid="bot-memory-history-undo" disabled={!row?.undoable || busy} onClick={undo}>{t('bots.memoryHistory.undoThis')}</Button>
        <Button ref={doneRef} size="md" variant="primary" data-testid="bot-memory-history-done" onClick={onClose}>{t('bots.memoryHistory.done')}</Button>
      </DialogFooter>
    </Dialog>
  );
}
