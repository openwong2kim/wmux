// ─── "Bring over from OpenClaw or Hermes…" (shared/botImportApps.ts) ───────
//
// A list of the bots main found in OpenClaw's and Hermes's folders on this
// computer: name, app and folder, marked when a bot here already came from
// one or runs on it (My Hermes, not offered). Picking one opens the bot
// file's preview (BotImportDialog), titled for the app; Add is the same.
import { useRef, useState } from 'react';
import type { ReactElement } from 'react';
import Dialog, { DialogBody, DialogFooter, DialogHeader } from '../ui/Dialog';
import Button from '../ui/Button';
import { BOT_IMPORT_APP_NAMES, type BotImportAppEntry } from '../../../shared/botImportApps';
import type { BotImportPreview } from '../../../shared/botPackage';
import { BotImportDialog, getBotPackagePort, type BotPackagePort } from './BotPackageDialogs';
import { useStore } from '../../stores';

type T = (key: string, vars?: Record<string, string | number>) => string;

export function BotImportAppsButton({ workspaceId, t, onAdded, port: p = getBotPackagePort() }: { workspaceId: string | null; t: T; onAdded?: (botId: string) => void; port?: BotPackagePort }): ReactElement | null {
  const [list, setList] = useState<{ token: string; entries: BotImportAppEntry[]; looked: string[] } | null>(null);
  const [picked, setPicked] = useState<{ token: string; preview: BotImportPreview } | null>(null);
  const [note, setNote] = useState<string | null>(null);
  // Bumped on Cancel: a pick or a re-list that resolves after it is dropped.
  const generation = useRef(0);
  if (!p.available || !workspaceId) return null;
  const open = () => {
    setNote(null);
    // Only the latest Open, and only until Cancel, may open the list.
    const gen = ++generation.current;
    void p.listApps().then((r) => {
      if (gen !== generation.current) return;
      if (r.ok) setList({ token: r.token, entries: r.entries, looked: r.looked });
      else setNote(r.message);
    }, () => { if (gen === generation.current) setNote(t('bots.package.failed')); });
  };
  return (
    <>
      <button type="button" data-testid="bot-import-apps-open" onClick={open} className="text-[12px] text-[var(--text-sub)] underline-offset-2 hover:underline">{t('bots.importApps.open')}</button>
      {note && <p role="status" className="m-0 text-[12px] text-[var(--text-sub)]">{note}</p>}
      {list && !picked && (
        <BotImportAppsDialog
          entries={list.entries}
          looked={list.looked}
          t={t}
          onCancel={() => { generation.current++; setList(null); }}
          onPick={(key) => {
            const gen = generation.current;
            return p.pickApp({ token: list.token, key }).then(async (r) => {
            if (gen !== generation.current) return;
            if (r.ok) { setPicked({ token: r.token, preview: r.preview }); return; }
            if (r.code !== 'expired') throw new Error(r.message);
            // An expired list is looked up again in place.
            const again = await p.listApps();
            if (gen !== generation.current) return;
            if (!again.ok) throw new Error(again.message);
            setList({ token: again.token, entries: again.entries, looked: again.looked });
            throw new Error(t('bots.importApps.refreshed'));
            });
          }}
        />
      )}
      {picked && (
        <BotImportDialog
          preview={picked.preview}
          t={t}
          // Back to the list, which is still held for this window.
          onCancel={() => setPicked(null)}
          onAdd={() => p.importBot({ token: picked.token, workspaceId }).then((r) => {
            if (!r.ok) throw new Error(r.message);
            setPicked(null);
            setList(null);
            useStore.getState().pushToast({ message: r.skillsOffered < r.skillsTotal ? t('bots.package.addedSome', { offered: r.skillsOffered, total: r.skillsTotal }) : t('bots.package.added'), level: r.skillsOffered < r.skillsTotal ? 'warn' : 'info' });
            onAdded?.(r.botId);
          })}
        />
      )}
    </>
  );
}

export function BotImportAppsDialog({ entries, looked, t, onCancel, onPick }: { entries: BotImportAppEntry[]; looked: string[]; t: T; onCancel: () => void; onPick: (key: string) => Promise<void> }): ReactElement {
  const cancelRef = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const pick = (key: string) => {
    setBusy(key);
    setError(null);
    void onPick(key).catch((err: unknown) => setError(err instanceof Error && err.message ? err.message : t('bots.package.failed'))).finally(() => setBusy(null));
  };
  return (
    <Dialog width={560} onClose={onCancel} initialFocusRef={cancelRef} data-testid="bot-import-apps-dialog">
      <DialogHeader title={t('bots.importApps.title')} description={t('bots.importApps.subtitle')} />
      <DialogBody>
        <div className="flex max-h-[60vh] flex-col gap-1 overflow-y-auto text-left">
          {entries.length === 0 ? (
            <div data-testid="bot-import-apps-empty" className="flex flex-col gap-1 py-2 text-[12px]">
              <p className="m-0 text-[var(--text-main)]">{t('bots.importApps.none')}</p>
              <p className="m-0 text-[var(--text-sub)]">{t('bots.importApps.looked', { places: looked.join(', ') })}</p>
            </div>
          ) : (
            <ul className="m-0 flex list-none flex-col gap-1 p-0" aria-label={t('bots.importApps.title')}>
              {entries.map((e) => {
                const blocked = !!e.usedBy;
                return (
                  <li key={e.key}>
                    <button
                      type="button"
                      data-testid="bot-import-apps-row"
                      disabled={blocked || busy !== null}
                      onClick={() => pick(e.key)}
                      className="flex w-full flex-col items-start gap-0.5 rounded-md border border-[var(--line)] px-3 py-2 text-left hover:border-[var(--line-strong)] disabled:cursor-default disabled:hover:border-[var(--line)]"
                    >
                      <span className={`text-[13px] ${blocked ? 'text-[var(--text-muted)]' : 'text-[var(--text-main)]'}`}>{e.name}</span>
                      <span className="text-[11px] text-[var(--text-sub)]">
                        {BOT_IMPORT_APP_NAMES[e.app]} · <span className="font-mono">{e.shownPath}</span>{e.fromEnv ? ` (${t('bots.importApps.fromEnv', { name: e.fromEnv })})` : ''}
                      </span>
                      {e.usedBy && <span className="text-[11px] text-[var(--text-sub)]">{t('bots.importApps.usedBy', { name: e.usedBy.name })}</span>}
                      {!e.usedBy && e.importedAs && <span className="text-[11px] text-[var(--text-sub)]">{t('bots.importApps.importedAs', { name: e.importedAs.name })}</span>}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          <p className="m-0 mt-2 text-[11px] text-[var(--text-muted)]">{t('bots.importApps.note')}</p>
          {error && <p role="alert" data-testid="bot-import-apps-error" className="m-0 text-[12px] text-[var(--accent-red)]">{error}</p>}
        </div>
      </DialogBody>
      <DialogFooter>
        <Button ref={cancelRef} size="md" variant="secondary" data-testid="bot-import-apps-cancel" onClick={onCancel}>{t('bots.package.cancel')}</Button>
      </DialogFooter>
    </Dialog>
  );
}
