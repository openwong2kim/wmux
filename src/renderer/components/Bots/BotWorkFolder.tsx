// ─── A bot's page: its work folder ──────────────────────────────────────────
//
// Where the bot keeps the owner's files (shared/botWorkFolder.ts), through the
// preload bridge `electronAPI.factory.workFolder` (main-window IPC): the path
// with Open folder, and under it the versions main kept of files the bot
// changed, newest first, each with Restore. Restore asks nothing: the file as
// it is now is kept first, so it can be taken back the same way. A drop on the
// bot's chat goes through here too (`putDrop`).
import { useCallback, useEffect, useRef, useState } from 'react';
import Button from '../ui/Button';
import { FOCUS_RING } from '../focusRing';
import { getFactoryBotPort } from '../Room/factoryPorts';
import { timeAgo } from '../../utils/timeAgo';
import type { BotWorkPreview, BotWorkFolderPhotosRequest, BotWorkFolderPutRequest, BotWorkFolderPutResult, BotWorkFolderSimpleResult, BotWorkFolderView } from '../../../shared/botWorkFolder';

type T = (key: string, vars?: Record<string, string | number>) => string;

export interface BotWorkFolderPort {
  readonly available: boolean;
  read(botId: string): Promise<BotWorkFolderView>;
  open(botId: string): Promise<BotWorkFolderSimpleResult>;
  /** The folder a bot of this name would get. */
  preview?(name: string): Promise<BotWorkPreview>;
  put(req: BotWorkFolderPutRequest): Promise<BotWorkFolderPutResult>;
  /** Photos staged on a message. */
  putPhotos?(req: BotWorkFolderPhotosRequest): Promise<BotWorkFolderPutResult>;
  restore(req: { botId: string; id: string }): Promise<BotWorkFolderSimpleResult>;
}

const UNAVAILABLE = { ok: false as const, error: 'Work folders are not available in this build.' };

let port: BotWorkFolderPort | null = null;
let bridged: BotWorkFolderPort | null = null;

export function getBotWorkFolderPort(): BotWorkFolderPort {
  if (port) return port;
  if (bridged) return bridged;
  const b = (globalThis as { electronAPI?: { factory?: { workFolder?: Partial<BotWorkFolderPort> } } }).electronAPI?.factory?.workFolder;
  const made: BotWorkFolderPort = {
    available: !!b?.read && !!b.open && !!b.put && !!b.restore,
    read: (botId) => b?.read?.(botId) ?? Promise.resolve(UNAVAILABLE),
    open: (botId) => b?.open?.(botId) ?? Promise.resolve(UNAVAILABLE),
    put: (req) => b?.put?.(req) ?? Promise.resolve(UNAVAILABLE),
    restore: (req) => b?.restore?.(req) ?? Promise.resolve(UNAVAILABLE),
    ...(b?.preview ? { preview: b.preview } : {}),
    ...(b?.putPhotos ? { putPhotos: b.putPhotos } : {}),
  };
  // Kept once there is a bridge: its functions are effect dependencies.
  if (b) bridged = made;
  return made;
}

/** Tests, or a host that wires it another way. */
export function setBotWorkFolderPort(next: BotWorkFolderPort | null): void {
  port = next;
  bridged = null;
}

/** The forms that say where a bot will work ask again once the owner chose
 *  another place (Settings/BotRootSetting.tsx). */
const rootListeners = new Set<() => void>();
export function onBotRootChanged(fn: () => void): () => void {
  rootListeners.add(fn);
  return () => { rootListeners.delete(fn); };
}
export function botRootChanged(): void {
  for (const fn of [...rootListeners]) fn();
}

/** How many kept versions show before Show more, and how many more it adds. */
export const KEPT_PAGE = 5;

export interface PutSaid {
  message: string;
  level: 'info' | 'error';
}

/** What went into the folder, and what did not and why (the first three). */
export function putSaid(r: BotWorkFolderPutResult | null, name: string, t: T): PutSaid | null {
  if (!r) return { message: t('bots.folder.putFailed'), level: 'error' };
  if (!r.ok) return { message: r.error, level: 'error' };
  const more = Math.max(0, r.refused.length - 3) + (r.more ?? 0);
  const said = [
    ...(r.put.length > 0 ? [t('bots.folder.put', { name, files: r.put.join(', ') })] : []),
    ...r.refused.slice(0, 3).map((f) => t(`bots.folder.refused.${f.reason}`, { name: f.name })),
    ...(more > 0 ? [t('bots.folder.refused.more', { count: more })] : []),
  ];
  return said.length > 0 ? { message: said.join(' '), level: r.refused.length > 0 ? 'error' : 'info' } : null;
}

/** The files of a drop go into the bot's folder. What to say. */
export async function putDrop(botId: string, name: string, registerDrop: () => Promise<string | null>, t: T, p: BotWorkFolderPort = getBotWorkFolderPort()): Promise<PutSaid | null> {
  const token = await registerDrop();
  return putSaid(token ? await p.put({ botId, token }).catch(() => null) : null, name, t);
}

export function BotWorkFolder({ botId, name, t, Row, port: p = getBotWorkFolderPort() }: {
  botId: string; name: string; t: T; port?: BotWorkFolderPort;
  Row: (props: { label: string; testId?: string; hint?: React.ReactNode; children: React.ReactNode }) => React.ReactElement;
}): React.ReactElement | null {
  const [view, setView] = useState<Extract<BotWorkFolderView, { ok: true }> | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [shown, setShown] = useState(KEPT_PAGE);
  const [unread, setUnread] = useState(false);
  const [note, setNote] = useState<{ text: string; failed: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const reload = useCallback(() => {
    if (!p.available) return;
    p.read(botId).then((r) => {
      setUnread(!r?.ok);
      if (!r?.ok) return;
      setView(r);
      // None yet: where it will be.
      if (!r.path && r.available) p.preview?.(name).then((n) => { if (n.ok) setNext(n.path); }, () => undefined);
    }, () => setUnread(true));
  }, [p, botId, name]);
  useEffect(() => {
    reload();
    return getFactoryBotPort().subscribe(reload);
  }, [reload]);
  if (p.available && !view && unread) {
    return (
      <Row label={t('bots.folder.label')} testId="work-folder">
        <div className="flex items-center gap-2" data-bot-work-folder-unread>
          <p role="alert" className="min-w-0 flex-1 text-[12px] text-[var(--accent-red)]">{t('bots.folder.unread')}</p>
          <Button size="sm" variant="secondary" data-testid="bot-work-folder-retry" onClick={reload}>{t('bots.folder.retry')}</Button>
        </div>
      </Row>
    );
  }
  if (!p.available || !view?.available) return null;
  const act = (run: () => Promise<BotWorkFolderSimpleResult>, failed: string, done?: string): void => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setNote(null);
    run().then((r) => setNote(r.ok ? (done ? { text: done, failed: false } : null) : { text: r.error, failed: true }), () => setNote({ text: failed, failed: true }))
      .finally(() => {
        inFlight.current = false;
        setBusy(false);
        reload();
      });
  };
  return (
    <Row label={t('bots.folder.label')} testId="work-folder" hint={t('bots.folder.hint')}>
      <div className="flex items-center gap-2" data-bot-work-folder>
        <span className={`min-w-0 flex-1 truncate text-[12px] ${view.path || next ? 'font-mono text-[var(--text-main)]' : 'text-[var(--text-muted)]'}`} title={view.path ?? t('bots.folder.none')}>{view.shown ?? view.path ?? next ?? t('bots.folder.none')}</span>
        <Button size="sm" variant="secondary" disabled={busy} data-testid="bot-work-folder-open" onClick={() => act(() => p.open(botId), t('bots.folder.openFailed'))}>{t('bots.folder.open')}</Button>
      </div>
      {view.kept.length > 0 && (
        <div className="mt-2 text-[12px]" data-bot-kept-files>
          <span className="text-[var(--text-muted)]">{t('bots.folder.kept')}</span>
          <ul className="space-y-0.5">
            {view.kept.slice(0, shown).map((k) => (
              <li key={k.id} data-bot-kept-file={k.path} className="flex items-center gap-2">
                <span className="min-w-0 flex-1 truncate font-mono text-[var(--text-main)]" title={k.path}>{k.path}</span>
                <span className="shrink-0 text-[11px] text-[var(--text-muted)]">{timeAgo(k.at)}</span>
                <button
                  type="button"
                  disabled={busy}
                  data-testid={`bot-kept-restore-${k.id}`}
                  aria-label={t('bots.folder.restoreFile', { file: k.path })}
                  onClick={() => act(() => p.restore({ botId, id: k.id }), t('bots.folder.restoreFailed'), t('bots.folder.restored', { file: k.path }))}
                  className={`shrink-0 text-[11px] text-[var(--text-muted)] hover:text-[var(--text-main)] disabled:opacity-50 ${FOCUS_RING}`}
                >
                  {t('bots.folder.restore')}
                </button>
              </li>
            ))}
          </ul>
          {view.kept.length > shown && (
            <button type="button" data-testid="bot-kept-more" onClick={() => setShown((n) => n + KEPT_PAGE)} className={`mt-0.5 text-[11px] text-[var(--text-muted)] hover:text-[var(--text-main)] ${FOCUS_RING}`}>{t('bots.commands.showMore')}</button>
          )}
        </div>
      )}
      {note && <p role={note.failed ? 'alert' : 'status'} className={`mt-1 text-[11px] ${note.failed ? 'text-[var(--accent-red)]' : 'text-[var(--text-muted)]'}`}>{note.text}</p>}
    </Row>
  );
}
