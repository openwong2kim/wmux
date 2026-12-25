// Under words a bot saved in a conversation that had read a folder the owner
// connected: which folder, and the owner's one press that says these words are
// not private (shared/botSavedFrom.ts). Nothing under any other words. A press
// can be taken back while the line is there.
import { useEffect, useState } from 'react';
import type { SavedFromBridge } from '../../../shared/botSavedFrom';
import { FOCUS_RING } from '../focusRing';

type T = (key: string, vars?: Record<string, string | number>) => string;

function bridge(): SavedFromBridge | null {
  return (globalThis as { electronAPI?: { factory?: { savedFrom?: SavedFromBridge } } }).electronAPI?.factory?.savedFrom ?? null;
}

const nameOf = (folder: string): string => folder.split(/[\\/]/).filter(Boolean).pop() ?? folder;

export function SavedFromLine({ botId, texts, t, disabled = false }: { botId: string; texts: ReadonlyArray<string | null | undefined>; t: T; disabled?: boolean }): React.ReactElement | null {
  const [folders, setFolders] = useState<string[] | null>(null);
  const [undo, setUndo] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const words = JSON.stringify(texts.filter((x): x is string => !!x));
  useEffect(() => {
    let live = true;
    setUndo(null);
    setFailed(false);
    setFolders(null);
    void bridge()?.read({ botId, texts: JSON.parse(words) as string[] }).then((r) => { if (live) setFolders(r.ok ? r.folders : null); }, () => undefined);
    return () => { live = false; };
  }, [botId, words]);
  const b = bridge();
  if (!b || (!folders && !undo)) return null;
  const run = async (act: () => Promise<boolean>): Promise<void> => {
    setBusy(true);
    setFailed(!(await act().catch(() => false)));
    setBusy(false);
  };
  const press = () => run(async () => {
    const r = await b.notPrivate({ botId, texts: JSON.parse(words) as string[] });
    if (r.ok) setUndo(r.undo);
    return r.ok;
  });
  const back = () => run(async () => {
    const r = await b.undo({ botId, undo: undo ?? '' });
    if (r.ok) setUndo(null);
    return r.ok;
  });
  const names = (folders ?? []).map(nameOf).join(', ');
  const said = undo ? t('bots.savedFrom.done') : names ? t((folders ?? []).length > 1 ? 'bots.savedFrom.folders' : 'bots.savedFrom.folder', { folders: names }) : t('bots.savedFrom.unknown');
  return (
    <p data-saved-from={undo ? 'done' : 'folder'} title={undo ? undefined : folders?.join('\n')} className="text-[11px] text-[var(--text-muted)]">
      <span className="break-words">{said}</span>
      {' · '}
      <button type="button" data-saved-from-act={undo ? 'undo' : 'not-private'} disabled={busy || disabled} title={undo ? undefined : t('bots.savedFrom.notPrivateTitle')} onClick={() => void (undo ? back() : press())} className={`rounded-[4px] hover:text-[var(--text-main)] disabled:opacity-50 ${FOCUS_RING}`}>
        {t(undo ? 'bots.savedFrom.undo' : 'bots.savedFrom.notPrivate')}
      </button>
      {failed && <span role="alert" className="text-[var(--accent-red)]">{` ${t('bots.savedFrom.failed')}`}</span>}
    </p>
  );
}
