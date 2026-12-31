// ─── A bot's page: the folders the owner connected ─────────────────────────
//
// shared/botConnectedFolder.ts, through the preload bridge
// `electronAPI.factory.connected` (main-window IPC). One line per folder: its
// path, "When new files come" (the Schedules page's form for it,
// Schedules/FilesRoutine.tsx), Rules and Disconnect; Rules opens what the bot may do there and its two
// switches. Main asks for the
// folder in the system's own dialog and says why one is not taken. The new-bot
// forms pick folders the same way (useNewBotFolders, NewBotFolders): main keeps
// them until the bot is made, then connects them.
import { useCallback, useEffect, useRef, useState } from 'react';
import Button from '../ui/Button';
import SegmentedControl from '../ui/SegmentedControl';
import Switch from '../ui/Switch';
import { FOCUS_RING } from '../focusRing';
import { useStore } from '../../stores';
import { trashesInFolders } from '../../../shared/botFolderChange';
import { systemHere } from './botsProfile';
import { SettingRow } from './BotSettingsRow';
import type { BotConnectedPick, BotConnectedSetRequest, BotConnectedView } from '../../../shared/botConnectedFolder';

type T = (key: string, vars?: Record<string, string | number>) => string;

export interface BotConnectedPort {
  list(botId: string): Promise<BotConnectedView>;
  connect(botId: string): Promise<BotConnectedView>;
  set(req: BotConnectedSetRequest): Promise<BotConnectedView>;
  disconnect(req: { botId: string; path: string }): Promise<BotConnectedView>;
  /** For a bot that is not made yet. */
  pick?(req: { tokens: string[] }): Promise<BotConnectedPick>;
  attach?(req: { botId: string; tokens: string[] }): Promise<BotConnectedView>;
}

export function getBotConnectedPort(): BotConnectedPort | null {
  return (globalThis as { electronAPI?: { factory?: { connected?: BotConnectedPort } } }).electronAPI?.factory?.connected ?? null;
}

type Shown = Extract<BotConnectedView, { ok: true }>;

/** `searches`: the bot may search the web, so what it read in a folder that
 *  allows it can go out in a search. */
export function BotConnectedFolders({ botId, t, searches = false, port: p = getBotConnectedPort() }: { botId: string; t: T; searches?: boolean; port?: BotConnectedPort | null }): React.ReactElement | null {
  const [view, setView] = useState<Shown | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  /** What is in force but not on disk. */
  const [unsaved, setUnsaved] = useState<'disconnected' | 'changed' | null>(null);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  useEffect(() => {
    let live = true;
    p?.list(botId).then((r) => { if (live && r.ok) setView(r); }, () => undefined);
    return () => { live = false; };
  }, [p, botId]);
  if (!p || !view?.available) return null;
  const act = (run: () => Promise<BotConnectedView>, done?: (next: Shown) => void, what: 'disconnected' | 'changed' = 'changed'): void => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setFailed(null);
    setUnsaved(null);
    run().then((r) => {
      if (!r.ok) {
        setFailed(r.error);
        return;
      }
      setView(r);
      if (r.unsaved) setUnsaved(what);
      done?.(r);
    }, () => setFailed(t('bots.connected.failed'))).finally(() => {
      inFlight.current = false;
      setBusy(false);
    });
  };
  const textButton = `shrink-0 text-[11px] text-[var(--text-muted)] hover:text-[var(--text-main)] disabled:opacity-50 ${FOCUS_RING}`;
  const rule = (path: string, key: 'outside' | 'noSearch', on: boolean): React.ReactElement => (
    <div className="flex items-start gap-3">
      <div className="min-w-0 flex-1">
        <div className="text-[var(--text-main)]">{t(`bots.connected.${key}`)}</div>
        <div className="text-[11px] text-[var(--text-muted)]">{t(`bots.connected.${key}Hint`)}</div>
      </div>
      <Switch checked={on} disabled={busy} aria-label={t(`bots.connected.${key}`)} data-testid={`bot-connected-${key}`} onCheckedChange={(next) => act(() => p.set({ botId, path, [key]: next }))} />
    </div>
  );
  return (
    <SettingRow
      id="connected-folders"
      name={t('bots.connected.label')}
      value={view.folders.map((f) => f.shown.split(/[\\/]/).filter(Boolean).pop() ?? f.shown).join(', ') || t('botsPage.settings.none')}
      line={view.folders.length > 0 ? [t('bots.connected.line'), searches && view.folders.some((f) => !f.noSearch) && t('bots.connected.lineSearch')].filter(Boolean).join(' ') : undefined}
    >
      <p>{t('bots.connected.hint')}</p>
      <div className="text-[12px]" data-bot-connected>
        {view.folders.length > 0 && (
          <ul className="mb-2 space-y-1">
            {view.folders.map((f) => (
              <li key={f.path} data-bot-connected-folder={f.path}>
                <div className="flex items-center gap-3">
                  <span className="min-w-0 flex-1 truncate font-mono text-[var(--text-main)]" title={f.path}>{f.shown}</span>
                  <button type="button" aria-label={`${t('schedules.newFiles.title')}: ${f.shown}`} data-testid="bot-connected-new-files" className={textButton} onClick={() => useStore.getState().openNewFilesRoutine({ botId, folder: f.path })}>{t('schedules.newFiles.title')}</button>
                  <button type="button" aria-expanded={open === f.path} aria-label={t('bots.connected.rulesOf', { folder: f.shown })} data-testid="bot-connected-rules" className={textButton} onClick={() => setOpen(open === f.path ? null : f.path)}>{t('bots.connected.rules')}</button>
                  <button type="button" disabled={busy} aria-label={t('bots.connected.disconnectOf', { folder: f.shown })} data-testid="bot-connected-disconnect" className={textButton} onClick={() => act(() => p.disconnect({ botId, path: f.path }), undefined, 'disconnected')}>{t('bots.connected.disconnect')}</button>
                </div>
                {open === f.path && (
                  <div className="mb-2 mt-1.5 space-y-2" data-bot-connected-switches>
                    <div className="flex items-start gap-3">
                      <div className="min-w-0 flex-1">
                        <div className="text-[var(--text-main)]">{t('bots.connected.access')}</div>
                        <div className="text-[11px] text-[var(--text-muted)]">{t(trashesInFolders(systemHere()) ? 'bots.connected.accessHint' : 'bots.connected.accessHintNoTrash')}</div>
                      </div>
                      <SegmentedControl
                        value={f.access}
                        ariaLabel={t('bots.connected.access')}
                        data-testid="bot-connected-access"
                        options={[{ value: 'read', label: t('bots.connected.access.read'), disabled: busy }, { value: 'ask', label: t('bots.connected.access.ask'), disabled: busy }]}
                        onValueChange={(access) => act(() => p.set({ botId, path: f.path, access }))}
                      />
                    </div>
                    {rule(f.path, 'outside', f.outside)}
                    {rule(f.path, 'noSearch', f.noSearch)}
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
        <Button
          size="sm"
          variant="secondary"
          disabled={busy}
          data-testid="bot-connected-add"
          onClick={() => act(() => p.connect(botId), (next) => {
            // A switch that came on by itself is shown.
            if (next.note === 'downloads') setOpen(next.folders[next.folders.length - 1]?.path ?? null);
          })}
        >
          {t('bots.connected.add')}
        </Button>
        {view.note && <p role="status" className="mt-1 text-[11px] text-[var(--text-muted)]">{t(`bots.connected.note.${view.note}`)}</p>}
        {(failed ?? unsaved) && <p role="alert" className="mt-1 text-[11px] text-[var(--accent-red)]">{failed ?? t(`bots.connected.unsaved.${unsaved}`)}</p>}
      </div>
    </SettingRow>
  );
}

type Picked = NonNullable<Extract<BotConnectedPick, { ok: true }>['folder']>;

/** The folders picked in a new-bot form. `attach` connects them to the bot that
 *  was made; what to say when one was not, or null. */
export function useNewBotFolders(t: T, port: BotConnectedPort | null = getBotConnectedPort()) {
  const [folders, setFolders] = useState<Picked[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const available = !!port?.pick && !!port.attach;
  const pick = useCallback(async () => {
    if (!port?.pick) return;
    setBusy(true);
    setError(null);
    try {
      const r = await port.pick({ tokens: folders.map((f) => f.token) });
      if (!r.ok) setError(r.error);
      else if (r.folder) {
        const one = r.folder;
        setFolders((had) => [...had, one]);
      }
    } catch {
      setError(t('bots.connected.failed'));
    } finally {
      setBusy(false);
    }
  }, [port, folders, t]);
  const remove = useCallback((token: string) => { setError(null); setFolders((had) => had.filter((f) => f.token !== token)); }, []);
  const attach = useCallback(async (botId: string): Promise<string | null> => {
    if (!port?.attach || folders.length === 0) return null;
    const r = await port.attach({ botId, tokens: folders.map((f) => f.token) }).catch(() => null);
    if (r?.ok) return r.unsaved ? t('bots.connected.unsaved.changed') : null;
    const lost = folders.filter((f) => r?.lost?.includes(f.token)).map((f) => f.shown).join(', ');
    return [r?.error, lost && t('bots.connected.pickAgain', { folders: lost })].filter(Boolean).join(' ') || t('bots.connected.failed');
  }, [port, folders, t]);
  return { available, folders, error, busy, pick, remove, attach };
}

/** The form's own row: a line per picked folder with Remove, and the button. */
export function NewBotFolders({ state, t, disabled = false }: { state: ReturnType<typeof useNewBotFolders>; t: T; disabled?: boolean }): React.ReactElement | null {
  if (!state.available) return null;
  const last = state.folders[state.folders.length - 1];
  return (
    <div className="min-w-0 flex-1 text-[12px]" data-new-bot-folders>
      {state.folders.length > 0 && (
        <ul className="mb-1 space-y-0.5">
          {state.folders.map((f) => (
            <li key={f.token} data-new-bot-folder={f.path} className="flex items-center gap-3">
              <span className="min-w-0 flex-1 truncate font-mono text-[var(--text-main)]" title={f.path}>{f.shown}</span>
              <button type="button" disabled={disabled} aria-label={t('bots.connected.removeOf', { folder: f.shown })} data-testid="new-bot-folder-remove" className={`shrink-0 text-[11px] text-[var(--text-muted)] hover:text-[var(--text-main)] disabled:opacity-50 ${FOCUS_RING}`} onClick={() => state.remove(f.token)}>{t('bots.connected.remove')}</button>
            </li>
          ))}
        </ul>
      )}
      <Button size="sm" variant="secondary" disabled={disabled || state.busy} data-testid="new-bot-folder-add" onClick={() => void state.pick()}>{t(state.folders.length > 0 ? 'bots.connected.addAnother' : 'bots.connected.addOptional')}</Button>
      {last?.note === 'downloads' && <p role="status" className="mt-1 text-[11px] text-[var(--text-muted)]">{t('bots.connected.note.downloadsNew')}</p>}
      {state.error && <p role="alert" className="mt-1 text-[11px] text-[var(--accent-red)]">{state.error}</p>}
    </div>
  );
}
