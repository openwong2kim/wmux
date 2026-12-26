// ─── Hand to bot… (shared/botHand.ts) ──────────────────────────────────────
//
// The owner hands a bot the panes of one workspace for a while: each pane at
// Watch (the bot reads it) or Drive (it may also send one message at a time
// to the agent there, when the owner asks). Opened from a pane tab's menu
// (that pane ticked) or a workspace row's menu. Main answers, per pane,
// whether it can be handed at all and whether Drive is possible
// (factory:hand:check); grant applies the same rule again.
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { HAND_DURATIONS, handUntilFor, type HandDuration, type HandLevel, type HandPaneCheck } from '../../../shared/botHand';
import { getWorkspaceLeafPanes } from '../../../shared/paneUtils';
import { splitShownTerminal } from '../Pane/surfaceKinds';
import { useStore } from '../../stores';
import { useT } from '../../hooks/useT';
import { activeAgentSlug, leafDisplayName, paneTag } from '../../utils/paneNaming';
import { useFactoryBots } from '../Room/useFactoryBots';
import Dialog, { DialogBody, DialogHeader } from '../ui/Dialog';
import Select from '../ui/Select';
import Button from '../ui/Button';
import { FOCUS_RING } from '../focusRing';
import { getBotHandPort, handOfPty, reloadHandGrants, useHandState, type BotHandPort } from './botHands';

// ── Where the dialog is open (one at a time, for the whole window) ─────────

export interface HandDialogTarget {
  workspaceId: string;
  /** The pane ticked when it opens (from a tab's menu). */
  ptyId?: string;
}

let target: HandDialogTarget | null = null;
const openListeners = new Set<() => void>();

/** Open Hand to bot… for a workspace (and, from a tab, its pane). */
export function openHandDialog(next: HandDialogTarget): void {
  target = next;
  for (const fn of [...openListeners]) fn();
}

function closeHandDialog(): void {
  target = null;
  for (const fn of [...openListeners]) fn();
}

function subscribeOpen(fn: () => void): () => void {
  openListeners.add(fn);
  return () => openListeners.delete(fn);
}

/** Mounted once in the app layout. */
export function HandDialogHost(): React.ReactElement | null {
  const open = useSyncExternalStore(subscribeOpen, () => target, () => null);
  if (!open) return null;
  return <HandDialog key={`${open.workspaceId}:${open.ptyId ?? ''}`} target={open} onClose={closeHandDialog} />;
}

// ── The dialog ──────────────────────────────────────────────────────────────

/** One pane the dialog lists: the active terminal of each leaf. */
export interface HandPaneRow {
  ptyId: string;
  /** What the pane header shows. */
  name: string;
  /** The pane's tag without the `#`. */
  tag: string;
}

/** The duration a new choice of levels suggests: Drive's is shorter. Pure. */
export function defaultHandDuration(levels: readonly HandLevel[]): HandDuration {
  return levels.includes('drive') ? '30m' : '2h';
}

export function HandDialog({ target: open, onClose, port = getBotHandPort(), now = Date.now }: {
  target: HandDialogTarget;
  onClose: () => void;
  port?: BotHandPort;
  now?: () => number;
}): React.ReactElement {
  const t = useT();
  const ws = useStore((s) => s.workspaces.find((w) => w.id === open.workspaceId) ?? null);
  const paneLabel = useStore((s) => s.paneLabel);
  const surfaceAgent = useStore((s) => s.surfaceAgent);
  const hands = useHandState();
  const bots = useFactoryBots(null).filter((r) => r.bot.enabled && !r.bot.parked);

  const rows = useMemo<HandPaneRow[]>(() => {
    if (!ws) return [];
    return getWorkspaceLeafPanes(ws).flatMap((leaf) => {
      // The tab the dialog opened from, else the terminal the leaf shows
      // (the same tab Pane draws beside an editor).
      const surface = (open.ptyId ? leaf.surfaces.find((s) => s.ptyId === open.ptyId) : undefined) ?? splitShownTerminal(leaf);
      if (!surface?.ptyId) return [];
      return [{ ptyId: surface.ptyId, name: leafDisplayName(paneLabel, ws, leaf, activeAgentSlug(surfaceAgent, leaf)), tag: paneTag(ws, leaf).slice(1) }];
    });
  }, [ws, paneLabel, surfaceAgent, open.ptyId]);

  const [botId, setBotId] = useState('');
  useEffect(() => { if (!botId && bots[0]) setBotId(bots[0].bot.id); }, [botId, bots]);
  const [picked, setPicked] = useState<Record<string, HandLevel>>(() => (open.ptyId ? { [open.ptyId]: 'watch' } : {}));
  const [duration, setDuration] = useState<HandDuration>('2h');
  const [durationTouched, setDurationTouched] = useState(false);
  const [checks, setChecks] = useState<Record<string, HandPaneCheck>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const ptyKey = rows.map((r) => r.ptyId).join(',');
  useEffect(() => {
    if (!ws || rows.length === 0) return;
    let live = true;
    port.check({ workspaceId: ws.id, ptyIds: rows.map((r) => r.ptyId), ...(botId ? { botId } : {}) }).then((r) => {
      if (!live || !r.ok) return;
      setChecks(Object.fromEntries(r.panes.map((p) => [p.ptyId, p])));
      // What this bot cannot be given goes back to Watch.
      const no = new Set(r.panes.filter((p) => !p.canDrive).map((p) => p.ptyId));
      setPicked((cur) => (Object.entries(cur).some(([id, l]) => l === 'drive' && no.has(id)) ? Object.fromEntries(Object.entries(cur).map(([id, l]) => [id, no.has(id) ? 'watch' : l])) : cur));
    }, () => undefined);
    return () => { live = false; };
  }, [ws?.id, ptyKey, port, botId]);

  // A pane another bot holds, or one main can no longer read, cannot be
  // handed: it may start ticked (the tab the dialog opened from), but it is
  // neither counted nor sent, so it never blocks the panes that can be.
  const unavailable = (ptyId: string): boolean => !!handOfPty(hands, ptyId) || checks[ptyId]?.live === false;
  const handable = rows.filter((r) => picked[r.ptyId] && !unavailable(r.ptyId));
  const levels = handable.map((r) => picked[r.ptyId]);
  useEffect(() => {
    if (!durationTouched) setDuration(defaultHandDuration(levels));
  }, [levels.join(','), durationTouched]);

  const until = handUntilFor(duration, now());
  const choices = HAND_DURATIONS.filter((d) => handUntilFor(d, now()) !== null);
  const anyDrive = levels.includes('drive');
  const blocked = !botId ? 'hand.dialog.noBots' : levels.length === 0 ? 'hand.dialog.pickPane' : until === null ? 'hand.dialog.pickTime' : null;

  const toggle = (ptyId: string) => setPicked((cur) => {
    const next = { ...cur };
    if (next[ptyId]) delete next[ptyId];
    else next[ptyId] = 'watch';
    return next;
  });
  const setLevel = (ptyId: string, level: HandLevel) => setPicked((cur) => ({ ...cur, [ptyId]: level }));

  const submit = async () => {
    if (blocked || busy || !ws) return;
    // The end time is counted from the moment Hand over is pressed, not
    // from the dialog's last render ("tonight" stays 23:59).
    const at = handUntilFor(duration, now());
    if (at === null) {
      setError(t('hand.dialog.pickTime'));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await port.grant({
        botId,
        workspaceId: ws.id,
        until: at,
        panes: handable.map((r) => ({ ptyId: r.ptyId, level: picked[r.ptyId], tag: r.tag })),
      });
      if (!res.ok) {
        setError(res.message);
        return;
      }
      reloadHandGrants();
      onClose();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog onClose={onClose} width={480} data-testid="hand-dialog">
      <DialogHeader title={t('hand.dialog.title')} closeLabel={t('settings.close')} />
      <DialogBody>
        <form className="flex flex-col gap-3 px-3 py-2" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
          <p className="text-[12px] text-[var(--text-sub)]">{t('hand.dialog.desc')}</p>
          <label className="flex items-center gap-2 text-[12px] text-[var(--text-sub)]">
            <span className="w-[96px] shrink-0">{t('hand.dialog.bot')}</span>
            <Select data-hand-bot value={botId} onChange={(e) => setBotId(e.target.value)} disabled={bots.length === 0}>
              {bots.map((r) => <option key={r.bot.id} value={r.bot.id}>{r.bot.name}</option>)}
            </Select>
          </label>
          <fieldset className="flex flex-col gap-1">
            <legend className="mb-1 text-[12px] text-[var(--text-sub)]">{t('hand.dialog.panes', { workspace: ws?.name ?? '' })}</legend>
            {rows.map((r) => {
              const check = checks[r.ptyId];
              const held = handOfPty(hands, r.ptyId);
              const off = unavailable(r.ptyId);
              const on = !!picked[r.ptyId] && !off;
              return (
                <div key={r.ptyId}>
                <div data-hand-pane={r.ptyId} className="ui-section-row w-full text-[13px]">
                  <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2">
                    <input type="checkbox" className={FOCUS_RING} checked={on} disabled={off} onChange={() => toggle(r.ptyId)} data-hand-pane-pick={r.ptyId} />
                    <span className="min-w-0 truncate">{r.name}</span>
                    <span className="shrink-0 font-mono text-[11px] text-[var(--text-muted)]">#{r.tag}</span>
                  </label>
                  {held ? (
                    <span className="shrink-0 text-[11px] text-[var(--text-muted)]">{t('hand.dialog.alreadyHanded', { bot: held.bot?.name ?? t('hand.aBot') })}</span>
                  ) : check && !check.live ? (
                    <span className="shrink-0 text-[11px] text-[var(--text-muted)]">{t('hand.dialog.notReadable')}</span>
                  ) : on ? (
                    <Select
                      aria-label={t('hand.dialog.levelFor', { pane: r.name })}
                      data-hand-pane-level={r.ptyId}
                      value={picked[r.ptyId]}
                      onChange={(e) => setLevel(r.ptyId, e.target.value as HandLevel)}
                      className="shrink-0"
                    >
                      <option value="watch">{t('hand.level.watch')}</option>
                      <option value="drive" disabled={!check?.canDrive}>
                        {check?.canDrive || !check?.noDrive ? t('hand.level.drive') : t(`hand.dialog.noDrive.${check.noDrive}`)}
                      </option>
                    </Select>
                  ) : null}
                </div>
                {on && check?.noDrive === 'app' && <p data-hand-pane-why className="px-2 pt-1 text-[11px] text-[var(--text-muted)]">{t('hand.dialog.appsWhy', { apps: (check.apps ?? []).join(', ') })}</p>}
                {on && check?.noDrive === 'key' && <p data-hand-pane-why className="px-2 pt-1 text-[11px] text-[var(--text-muted)]">{t('hand.dialog.keysWhy', { keys: (check.keys ?? []).join(', ') })}</p>}
                </div>
              );
            })}
            {rows.length === 0 && <p className="text-[12px] text-[var(--text-muted)]">{t('hand.dialog.noPanes')}</p>}
          </fieldset>
          <label className="flex items-center gap-2 text-[12px] text-[var(--text-sub)]">
            <span className="w-[96px] shrink-0">{t('hand.dialog.until')}</span>
            <Select data-hand-until value={duration} onChange={(e) => { setDuration(e.target.value as HandDuration); setDurationTouched(true); }}>
              {choices.map((d) => <option key={d} value={d}>{t(`hand.duration.${d}`)}</option>)}
            </Select>
          </label>
          {anyDrive && <p data-hand-drive-warning className="text-[12px] text-[var(--text-sub)]">{t('hand.dialog.driveWarning')}</p>}
          {error && <p role="alert" data-hand-error className="text-[12px] text-[var(--accent-red)]">{error}</p>}
          <div className="flex items-center justify-end gap-1.5">
            {blocked && <span data-hand-blocked className="mr-auto min-w-0 truncate text-[11px] text-[var(--text-muted)]">{t(blocked)}</span>}
            <Button type="button" size="sm" variant="ghost" onClick={onClose} disabled={busy}>{t('settings.factory.cancel')}</Button>
            <Button type="submit" size="sm" variant="primary" data-hand-submit disabled={!!blocked || busy}>{t('hand.dialog.submit')}</Button>
          </div>
        </form>
      </DialogBody>
    </Dialog>
  );
}
