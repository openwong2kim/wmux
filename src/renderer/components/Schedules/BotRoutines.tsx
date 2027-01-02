// ─── Bot routines ──────────────────────────────────────────────────────────
//
// The routines bots keep for themselves (main/factory/routines.ts) are not
// schedules the owner edits: a bot sets them in chat when the owner asks, and
// pauses them itself or when it is stopped. One that new files start the owner
// also makes here (FilesRoutine.tsx), and one that a changed web page starts
// (PageRoutine.tsx). The Schedules page lists them
// under the schedules, and a bot's profile lists its own — the title, the
// bot, when it runs and whether it is paused (and why) or, for a one-time
// routine, done (fired or missed). Selecting one shows it in the Schedules
// main pane, where the owner can run it now, pause or resume it, or delete it
// (main's owner-only routine.owner* commands). Read through
// `electronAPI.factory.listRoutines` (routine.list as the operator), again on
// every bot event and after each owner action.
import { routineTexts } from '../../../shared/botRoutine';
import { SavedFromLine } from '../Bots/SavedFromLine';
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import type { BotRoutine, RoutineSchedule } from '../../../shared/botRoutine';
import { CONNECTOR_SERVICES } from '../../../shared/connectorServices';
import { t } from '../../i18n';
import { useT } from '../../hooks/useT';
import { useStore } from '../../stores';
import Button from '../ui/Button';
import Dialog, { DialogFooter, DialogHeader } from '../ui/Dialog';
import { FOCUS_RING } from '../focusRing';
import { IconPlus } from '../icons';
import { describeDays, describeMonthly, formatWhen } from './format';
import { FilesRoutineNotes } from './FilesRoutine';
import { PageRoutineNotes } from './PageRoutine';
import { DAILY } from './scheduleModel';

interface RoutineBridge {
  listRoutines?: () => Promise<BotRoutine[]>;
  keptRoutines?: () => Promise<{ newer: number; unread: boolean }>;
  listBots?: (req?: { workspaceId?: string }) => Promise<{ bots: Array<{ bot: { id: string; name: string } }> }>;
  onBotEvent?: (cb: () => void) => () => void;
  routineOwner?: (action: RoutineOwnerAction, botId: string, routineId: string, card?: undefined, app?: string) => Promise<{ ok: true } | { ok: false; code: string; message: string }>;
}

export type RoutineOwnerAction = 'pause' | 'resume' | 'run' | 'remove' | 'drop-app';

/** Every mounted useBotRoutines reads again after an owner action. */
const reloaders = new Set<() => void>();

/** The owner's control on one routine. A refusal is an error toast with
 *  main's reason; Run now that was queued says so. */
export async function routineOwnerAct(action: RoutineOwnerAction, r: BotRoutine, app?: string): Promise<boolean> {
  const b = bridge();
  if (!b?.routineOwner) return false;
  try {
    const res = await (app === undefined ? b.routineOwner(action, r.botId, r.id) : b.routineOwner(action, r.botId, r.id, undefined, app));
    if (!res.ok) {
      useStore.getState().pushToast({ level: 'error', message: t('schedules.routines.error', { error: res.message }) });
      return false;
    }
    if (action === 'run') useStore.getState().pushToast({ level: 'info', message: t(r.schedule.kind === 'files' ? 'schedules.newFiles.started' : r.schedule.kind === 'page' ? 'schedules.routines.pageLooks' : 'schedules.routines.runStarted') });
    return true;
  } catch (err) {
    useStore.getState().pushToast({ level: 'error', message: t('schedules.routines.error', { error: err instanceof Error ? err.message : String(err) }) });
    return false;
  } finally {
    for (const reload of reloaders) reload();
  }
}

function bridge(): RoutineBridge | null {
  const f = (globalThis as { electronAPI?: { factory?: unknown } }).electronAPI?.factory;
  return f && typeof f === 'object' ? (f as RoutineBridge) : null;
}

type PageSchedule = Extract<RoutineSchedule, { kind: 'page' }>;
const pageAddress = (s: PageSchedule): string => s.url.replace(/^https:\/\/(?:www\.)?/, '').replace(/\/$/, '');
const pageWhenText = (s: PageSchedule): string => t(`schedules.routines.${s.part !== undefined ? 'pagePart' : s.word === undefined ? 'page' : s.gone ? 'pageGone' : 'pageWord'}`, { words: s.part ?? s.word ?? '' });

/** "Every 15 min", "Every 2 h", "Daily 09:00", "Mon Wed 09:00",
 *  "Monthly on day 1, 09:00", "Once Tomorrow 09:00",
 *  "When the page changes · example.com/notices". */
export function routineScheduleText(s: RoutineSchedule, now = Date.now()): string {
  if (s.kind === 'once') return t('schedules.routines.once', { when: formatWhen(s.at, now) });
  if (s.kind === 'page') return `${pageWhenText(s)} · ${pageAddress(s)}`;
  if (s.kind === 'interval') {
    const min = Math.round(s.everyMs / 60_000);
    return min >= 60 && min % 60 === 0 ? t('schedules.routines.everyHours', { count: min / 60 }) : t('schedules.routines.everyMinutes', { count: min });
  }
  if (s.kind === 'files') {
    const folder = s.folder.split(/[\\/]/).filter(Boolean).pop() ?? s.folder;
    return s.endings ? t('schedules.routines.filesOf', { folder, endings: s.endings.join(', ') }) : t('schedules.routines.files', { folder });
  }
  const time = `${String(s.hour).padStart(2, '0')}:${String(s.minute).padStart(2, '0')}`;
  if (s.kind === 'monthly') return describeMonthly(s.day, time);
  return `${describeDays(s.weekdays ?? DAILY)} ${time}`;
}

/** The state in words: when it runs next, why it is paused, or how a
 *  one-time routine ended (its time is in the schedule text already). */
export function routineStateText(r: BotRoutine, now = Date.now()): string {
  if (r.state === 'paused') return t(r.paused?.files ? `schedules.routines.paused.files.${r.paused.files}` : `schedules.routines.paused.${r.paused?.reason ?? 'owner'}`);
  if (r.state === 'done') return t(`schedules.routines.done.${r.done?.reason ?? 'missed'}`);
  if (r.files?.trouble) return t('schedules.newFiles.trouble.short');
  if (r.page?.stuck) return t('schedules.routines.pageStuck');
  if (r.page?.trouble) return t(`room.notice.page.why.${r.page.trouble}`);
  if (r.page?.waiting) return t('schedules.routines.pageWaiting');
  // In quiet hours its look waits, so its time may have passed.
  if (r.page && r.page.next > now) return formatWhen(r.page.next, now);
  return r.nextDueAt !== undefined && r.schedule.kind !== 'once' ? formatWhen(r.nextDueAt, now) : t('schedules.routines.active');
}

/** Every routine and the bots' names, or null while unread / without the
 *  factory bridge. Re-read on every bot event (a bot's routines changed is
 *  one of them), at most every 250 ms. `newer`: how many a newer wmux made,
 *  kept and not run here. `unread`: the file of the monthly ones could not be
 *  read. `failed`: none could be read yet. */
export function useBotRoutines(): { routines: BotRoutine[]; names: Record<string, string>; newer?: number; unread?: true; failed?: true } | null {
  const [state, setState] = useState<{ routines: BotRoutine[]; names: Record<string, string>; newer?: number; unread?: true; failed?: true } | null>(null);
  useEffect(() => {
    const b = bridge();
    if (!b?.listRoutines) return undefined;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    // Reads can overlap (a bot event, then an owner action); only the newest applies.
    let latest = 0;
    const load = async () => {
      const mine = ++latest;
      try {
        const [routines, bots, kept] = await Promise.all([b.listRoutines?.() ?? [], b.listBots?.({}) ?? { bots: [] }, b.keptRoutines?.() ?? null]);
        if (!alive || mine !== latest) return;
        const names: Record<string, string> = {};
        for (const row of bots.bots ?? []) names[row.bot.id] = row.bot.name;
        setState({ routines, names, ...(kept?.newer ? { newer: kept.newer } : {}), ...(kept?.unread ? { unread: true as const } : {}) });
      } catch {
        if (alive && mine === latest) setState((cur) => cur ?? { routines: [], names: {}, failed: true });
      }
    };
    void load();
    reloaders.add(load);
    const off = b.onBotEvent?.(() => {
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        void load();
      }, 250);
    });
    return () => {
      alive = false;
      reloaders.delete(load);
      if (timer) clearTimeout(timer);
      off?.();
    };
  }, []);
  return state;
}

/** "Release helper · Every 2 h · Today 14:20". The line is cut at its end: what
 *  needs the owner stands first, and a page's address last. */
export function routineMeta(r: BotRoutine, names: Record<string, string>): string {
  return routineLine(r, [names[r.botId] ?? t('room.actor.bot')]);
}

/** The same line for a bot's own page, which needs no name of a bot. */
export function routineLine(r: BotRoutine, bot: string[] = []): string {
  const state = routineStateText(r);
  const needsOwner = r.state === 'paused' || (r.state === 'active' && !!(r.files?.trouble || r.page?.stuck || r.page?.trouble));
  const [when, ...address] = r.schedule.kind === 'page' ? [pageWhenText(r.schedule), pageAddress(r.schedule)] : [routineScheduleText(r.schedule)];
  return [...(needsOwner ? [state, ...bot, when] : [...bot, when, state]), ...address].join(' · ');
}

/** The Schedules list's section of bot routines. Each row selects its routine
 *  into the main pane, as a schedule row does. `onNewFiles`: a bot has a folder
 *  connected, so the owner may make one that new files start; `onNewPage`: one
 *  is on Claude, so a web page may. Not drawn with none. */
export function BotRoutinesSection({ data, selectedId, onSelect, onNewFiles, onNewPage, making }: {
  data: { routines: BotRoutine[]; names: Record<string, string>; newer?: number; unread?: true } | null;
  selectedId: string | null;
  onSelect: (id: string) => void;
  onNewFiles?: () => void;
  onNewPage?: () => void;
  /** The form that is open for a new one. */
  making?: 'files' | 'page';
}): React.ReactElement | null {
  const tt = useT();
  if (!data || (data.routines.length === 0 && !onNewFiles && !onNewPage && !data.newer && !data.unread)) return null;
  return (
    <section aria-label={tt('schedules.routines.title')} data-bot-routines className="mt-3 flex flex-col gap-0.5">
      <h3 className="px-2.5 pb-1 text-[11px] font-[var(--title-weight,500)] text-[var(--text-muted)]">{tt('schedules.routines.title')}</h3>
      {onNewFiles && (
        <button type="button" className={`wmux-schedules-row wmux-schedules-new ${FOCUS_RING}`} aria-pressed={making === 'files'} onClick={onNewFiles} data-files-routine-new>
          <IconPlus size={14} />
          <span>{tt('schedules.newFiles.title')}</span>
        </button>
      )}
      {onNewPage && (
        <button type="button" className={`wmux-schedules-row wmux-schedules-new ${FOCUS_RING}`} aria-pressed={making === 'page'} onClick={onNewPage} data-page-routine-new>
          <IconPlus size={14} />
          <span>{tt('schedules.newPage.title')}</span>
        </button>
      )}
      <ul className="wmux-schedules-rows">
        {data.routines.map((r) => (
          <li key={r.id} data-bot-routine={r.id} data-state={r.state}>
            <button
              type="button"
              className={`wmux-schedules-row ${FOCUS_RING}`}
              aria-current={selectedId === r.id ? 'true' : undefined}
              data-off={r.state !== 'active' ? 'true' : undefined}
              onClick={() => onSelect(r.id)}
            >
              <span className="wmux-schedules-row-name"><span className="truncate">{r.title}</span></span>
              <span className="wmux-schedules-row-meta truncate">{routineMeta(r, data.names)}</span>
            </button>
          </li>
        ))}
      </ul>
      {data.unread && <p className="ui-row-error px-2.5" data-routines-unread>{tt('schedules.routines.unread')}</p>}
      {data.newer && <p className="ui-note px-2.5" data-routines-newer>{tt(data.newer === 1 ? 'schedules.routines.newerOne' : 'schedules.routines.newer', { count: data.newer })}</p>}
    </section>
  );
}

/** The selected routine in the schedule detail's grammar: its title, a muted
 *  `bot · schedule · state` line, Run now (an active one with a time), Pause or
 *  Resume, Edit (one the owner made, `onEdit`) and Delete, then what the bot is
 *  told when it runs. */
export function RoutineDetail({ routine: r, names, onEdit }: {
  routine: BotRoutine;
  names: Record<string, string>;
  onEdit?: () => void;
}): React.ReactElement {
  const tt = useT();
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const act = (action: RoutineOwnerAction, app?: string) => {
    setBusy(true);
    void routineOwnerAct(action, r, app).finally(() => setBusy(false));
  };
  return (
    <div className="wmux-schedule-detail" data-routine-detail={r.id}>
      <header className="wmux-schedule-detail-head">
        <div className="min-w-0 flex-1">
          <h2 className="wmux-schedule-pane-title truncate">{r.title}</h2>
          <p className="wmux-schedule-detail-next" data-routine-meta>{routineMeta(r, names)}</p>
        </div>
        {r.state === 'active' && r.schedule.kind !== 'files' && (
          <Button variant="secondary" size="sm" disabled={busy} onClick={() => act('run')} data-routine-run>
            {tt(r.schedule.kind === 'page' ? 'schedules.newPage.lookNow' : 'schedules.runNow')}
          </Button>
        )}
        {r.state === 'active' && (
          <Button variant="ghost" size="sm" disabled={busy} onClick={() => act('pause')} data-routine-pause>
            {tt('schedules.routines.pause')}
          </Button>
        )}
        {r.state === 'paused' && (
          <Button variant="ghost" size="sm" disabled={busy} onClick={() => act('resume')} data-routine-resume>
            {tt('schedules.routines.resume')}
          </Button>
        )}
        {onEdit && (
          <Button variant="ghost" size="sm" disabled={busy} onClick={onEdit} data-routine-edit>
            {tt('schedules.edit')}
          </Button>
        )}
        <Button variant="ghost" size="sm" disabled={busy} onClick={() => setConfirmDelete(true)} data-routine-delete>
          {tt('schedules.delete')}
        </Button>
      </header>
      {r.schedule.kind === 'files' && <FilesRoutineNotes routine={r} busy={busy} onStart={() => act('run')} />}
      <PageRoutineNotes routine={r} />
      {r.apps && (
        <section className="wmux-schedule-history" data-routine-apps>
          <h3 className="wmux-schedule-section-title">{tt('schedules.routines.reads')}</h3>
          <ul className="m-0 flex list-none flex-col gap-1 p-0">
            {r.apps.map((id) => {
              const app = CONNECTOR_SERVICES.find((s) => s.id === id)?.name ?? id;
              return (
                <li key={id} className="flex items-center gap-2 text-[13px] text-[var(--text-main)]">
                  {app}
                  {r.apps!.length > 1 && (
                    <Button variant="ghost" size="sm" disabled={busy} onClick={() => act('drop-app', id)} aria-label={tt('schedules.routines.dropApp', { app })} data-routine-drop-app={id}>
                      {tt('schedules.routines.drop')}
                    </Button>
                  )}
                </li>
              );
            })}
          </ul>
          {r.lastRun && <p className="ui-note" data-routine-last-run>{tt(`schedules.routines.lastRun.${r.lastRun.ended}`, { when: formatWhen(r.lastRun.at, Date.now()) })}</p>}
        </section>
      )}
      <section className="wmux-schedule-history">
        <h3 className="wmux-schedule-section-title">{tt(r.apps ? 'schedules.routines.asks' : 'schedules.routines.prompt')}</h3>
        <p className="ui-note whitespace-pre-wrap" data-routine-prompt>{r.prompt}</p>
        <SavedFromLine botId={r.botId} texts={routineTexts(r)} t={tt} />
        <p className="ui-note">{tt(r.apps ? 'schedules.routines.appsNote' : r.schedule.kind === 'files' ? 'schedules.newFiles.ownerNote' : r.schedule.kind === 'page' ? 'schedules.routines.pageNote' : 'schedules.routines.ownerNote')}</p>
      </section>

      {confirmDelete && createPortal(
        <Dialog role="alertdialog" onClose={() => setConfirmDelete(false)} width={420}>
          <DialogHeader title={tt('schedules.routines.deleteTitle')} description={tt('schedules.routines.deleteBody', { name: r.title })} />
          <DialogFooter>
            <Button variant="ghost" onClick={() => setConfirmDelete(false)}>{tt('schedules.cancel')}</Button>
            <Button
              variant="danger"
              onClick={() => {
                setConfirmDelete(false);
                void routineOwnerAct('remove', r).then((ok) => {
                  // Another routine picked while the delete ran stays selected.
                  if (ok && useStore.getState().schedulesRoutineId === r.id) useStore.getState().selectRoutine(null);
                });
              }}
              data-routine-delete-confirm
            >
              {tt('schedules.delete')}
            </Button>
          </DialogFooter>
        </Dialog>,
        document.body,
      )}
    </div>
  );
}
