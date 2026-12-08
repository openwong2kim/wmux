// Adapted from stablyai/orca@0d01757c8 (src/renderer/src/components/bots/use-bot-tidy-up.ts, src/shared/bots/bot-memory-history-copy.ts), MIT
//
// ─── A bot's memory tidy-up: Memory upkeep, and the review with Undo ───────
//
// The tidy-up (shared/botMemoryTidy.ts) merges a bot's repeated notes and
// drops duplicates at night, applied first and reviewed after. Two views:
//   MemoryUpkeep   the Memory & skills row: the switch, when it last tidied
//                  (with Review), and Tidy now.
//   TidyReview     a dialog of the last run, each change shown whole, before
//                  and after; Undo puts it back, Done closes. Focus starts on
//                  Done, so Undo is never one key away.
// The bot's chat line ("Tidied its notes · N changes") opens the review too.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import Dialog, { DialogBody, DialogFooter, DialogHeader } from '../ui/Dialog';
import Button from '../ui/Button';
import Switch from '../ui/Switch';
import { getFactoryBotPort } from '../Room/factoryPorts';
import type { TidyReadResult, TidyRow, TidySetEnabledRequest, TidySimpleResult, TidyStatus, TidyUndoRequest, TidyUndoResult } from '../../../shared/botMemoryTidy';

type T = (key: string, vars?: Record<string, string | number>) => string;

export interface BotMemoryTidyPort {
  readonly available: boolean;
  read(botId: string): Promise<TidyReadResult>;
  undo(req: TidyUndoRequest): Promise<TidyUndoResult>;
  setEnabled(req: TidySetEnabledRequest): Promise<TidySimpleResult>;
  runNow(botId: string): Promise<TidySimpleResult>;
}

const UNAVAILABLE = { ok: false as const, error: 'The tidy-up is not available in this build.' };

function bridgePort(): BotMemoryTidyPort {
  const api = (globalThis as { electronAPI?: { factory?: { memory?: { tidy?: Partial<BotMemoryTidyPort> } } } }).electronAPI;
  const b = api?.factory?.memory?.tidy;
  return {
    available: !!b?.read && !!b.undo && !!b.setEnabled && !!b.runNow,
    read: (botId) => b?.read?.(botId) ?? Promise.resolve(UNAVAILABLE),
    undo: (req) => b?.undo?.(req) ?? Promise.resolve(UNAVAILABLE),
    setEnabled: (req) => b?.setEnabled?.(req) ?? Promise.resolve(UNAVAILABLE),
    runNow: (botId) => b?.runNow?.(botId) ?? Promise.resolve(UNAVAILABLE),
  };
}

let port: BotMemoryTidyPort | null = null;

export function getBotMemoryTidyPort(): BotMemoryTidyPort {
  port ??= bridgePort();
  return port;
}

/** Tests, or a host that wires it another way. */
export function setBotMemoryTidyPort(next: BotMemoryTidyPort | null): void {
  port = next;
}

/** One bot's tidy-up state, read again on every bot event; `error` when
 *  the last read failed. */
export function useTidyStatus(botId: string | null, p: BotMemoryTidyPort = getBotMemoryTidyPort()): { status: TidyStatus | null; error: string | null } {
  const [status, setStatus] = useState<TidyStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(() => {
    if (!p.available || !botId) return;
    p.read(botId).then((r) => {
      if (r?.ok) {
        setStatus(r.status);
        setError(null);
      } else setError(r?.error ?? 'The tidy-up could not be read.');
    }, () => setError('The tidy-up could not be read.'));
  }, [p, botId]);
  useEffect(() => {
    reload();
    return getFactoryBotPort().subscribe(reload);
  }, [reload]);
  return { status, error };
}

function clock(at: number): string {
  return new Date(at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

/** The Memory & skills row. */
export function MemoryUpkeep({ botId, t, port: p = getBotMemoryTidyPort() }: { botId: string; t: T; port?: BotMemoryTidyPort }): ReactElement | null {
  const { status } = useTidyStatus(botId, p);
  // The run the review opened on, kept while it is open: an Undo (or a new
  // run) changes the live status under it.
  const [reviewRow, setReviewRow] = useState<TidyRow | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [tidying, setTidying] = useState(false);
  if (!p.available || !status) return null;
  const act = (run: () => Promise<TidySimpleResult>, setBusy: (v: boolean) => void) => {
    setError(null);
    setBusy(true);
    void run().then((r) => { if (!r.ok) setError(r.error); }, () => setError(t('bots.memoryTidy.failed'))).finally(() => setBusy(false));
  };
  const running = status.running || tidying;
  return (
    <div className="flex items-baseline gap-3 py-1 text-[12px]" data-bots-profile-memory-upkeep>
      <span className="w-[112px] shrink-0 text-[var(--text-muted)]">{t('bots.memoryTidy.label')}</span>
      <div className="min-w-0 flex-1 space-y-1">
        <label className="flex items-center gap-2 text-[var(--text-main)]">
          <Switch
            checked={status.enabled}
            aria-label={t('bots.memoryTidy.switch')}
            data-testid="bot-memory-tidy-switch"
            disabled={saving}
            onCheckedChange={(v) => act(() => p.setEnabled({ botId, enabled: v }), setSaving)}
          />
          <span>{t('bots.memoryTidy.switch')}</span>
        </label>
        <p className="m-0 text-[11px] text-[var(--text-muted)]">{status.autoOff ? t('bots.memoryTidy.autoOff') : t('bots.memoryTidy.hint')}</p>
        <div className="flex flex-wrap items-center gap-2 text-[11px] text-[var(--text-muted)]">
          {status.row && (
            <>
              <span data-testid="bot-memory-tidy-last">{t('bots.memoryTidy.last', { time: clock(status.row.at), count: status.row.ops.length })}</span>
              <button type="button" data-testid="bot-memory-tidy-review" onClick={() => setReviewRow(status.row ?? null)} className="text-[var(--text-sub)] underline-offset-2 hover:underline">{t('bots.memoryTidy.review')}</button>
              <span aria-hidden="true">·</span>
            </>
          )}
          <Button size="sm" variant="secondary" data-testid="bot-memory-tidy-now" disabled={running} onClick={() => act(() => p.runNow(botId), setTidying)}>
            {running ? t('bots.memoryTidy.running') : t('bots.memoryTidy.now')}
          </Button>
        </div>
        {error && <p role="alert" className="m-0 text-[11px] text-[var(--text-sub)]">{error}</p>}
      </div>
      {reviewRow && <TidyReview botId={botId} row={reviewRow} t={t} port={p} onClose={() => setReviewRow(null)} />}
    </div>
  );
}

/** The bot's chat line's Review: the dialog for the bot's last run, read
 *  when it opens. Nothing when there is no run to show. */
export function TidyReviewFromChat({ botId, t, onClose, port: p = getBotMemoryTidyPort() }: { botId: string; t: T; onClose: () => void; port?: BotMemoryTidyPort }): ReactElement | null {
  const { status, error } = useTidyStatus(botId, p);
  // The run as it read when the dialog opened, kept until Done.
  const [opened, setOpened] = useState<TidyRow | 'gone' | null>(null);
  useEffect(() => {
    if (opened === null && status) setOpened(status.row ?? 'gone');
  }, [status, opened]);
  if (opened === null) return error ? <TidyGone t={t} onClose={onClose} text={error} /> : null;
  if (opened === 'gone') return <TidyGone t={t} onClose={onClose} />;
  return <TidyReview botId={botId} row={opened} t={t} port={p} onClose={onClose} />;
}

function TidyGone({ t, onClose, text }: { t: T; onClose: () => void; text?: string }): ReactElement {
  return (
    <Dialog width={420} onClose={onClose} data-testid="bot-memory-tidy-review">
      <DialogHeader title={t('bots.memoryTidy.title')} />
      <DialogBody><p className="m-0 text-[13px] text-[var(--text-sub)]">{text ?? t('bots.memoryTidy.gone')}</p></DialogBody>
      <DialogFooter><Button size="md" variant="primary" onClick={onClose}>{t('bots.memoryTidy.done')}</Button></DialogFooter>
    </Dialog>
  );
}

function TidyReview({ botId, row, t, port: p, onClose }: { botId: string; row: TidyRow; t: T; port: BotMemoryTidyPort; onClose: () => void }): ReactElement {
  const doneRef = useRef<HTMLButtonElement>(null);
  const [result, setResult] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const undo = () => {
    setBusy(true);
    void p.undo({ botId, at: row.at }).then((r) => {
      setResult(r.ok ? (r.left > 0 ? t('bots.memoryTidy.undoneLeft', { count: r.left }) : t('bots.memoryTidy.undone')) : r.error);
    }, () => setResult(t('bots.memoryTidy.failed'))).finally(() => setBusy(false));
  };
  return (
    <Dialog width={520} onClose={onClose} initialFocusRef={doneRef} data-testid="bot-memory-tidy-review">
      <DialogHeader title={t('bots.memoryTidy.title')} description={t('bots.memoryTidy.subtitle', { time: clock(row.at), count: row.ops.length })} />
      <DialogBody>
        <div className="flex flex-col gap-3">
          <ul className="m-0 list-none rounded-[12px] border border-[var(--line)] p-0 text-left" data-testid="bot-memory-tidy-ops">
            {row.ops.map((op, i) => (
              <li key={i} data-op={op.kind} className={`flex flex-col gap-1 px-3 py-2 ${i > 0 ? 'border-t border-[var(--line)]' : ''}`}>
                <span className="text-[13px] text-[var(--text-main)]">
                  {op.kind === 'merge' ? t('bots.memoryTidy.merged', { count: op.originals.length }) : t('bots.memoryTidy.removed')}
                </span>
                <span className="text-[11px] text-[var(--text-muted)]">{t('bots.memoryTidy.before')}</span>
                {(op.kind === 'merge' ? op.originals : [op.original]).map((text, k) => (
                  <span key={k} className="text-[12px] leading-snug text-[var(--text-sub)]">{text}</span>
                ))}
                <span className="text-[11px] text-[var(--text-muted)]">{op.kind === 'merge' ? t('bots.memoryTidy.after') : t('bots.memoryTidy.keptIn')}</span>
                <span className="text-[12px] leading-snug text-[var(--text-main)]">{op.kind === 'merge' ? op.text : op.keptIn}</span>
              </li>
            ))}
          </ul>
          <p className="m-0 text-left text-[11px] text-[var(--text-muted)]">{t('bots.memoryTidy.undoNote')}</p>
          {result && <p role="status" data-testid="bot-memory-tidy-result" className="m-0 text-[12px] text-[var(--text-sub)]">{result}</p>}
        </div>
      </DialogBody>
      <DialogFooter>
        {!result && <Button size="md" variant="secondary" data-testid="bot-memory-tidy-undo" disabled={busy} onClick={undo}>{t('bots.memoryTidy.undo')}</Button>}
        <Button ref={doneRef} size="md" variant="primary" data-testid="bot-memory-tidy-done" onClick={onClose}>{t('bots.memoryTidy.done')}</Button>
      </DialogFooter>
    </Dialog>
  );
}
