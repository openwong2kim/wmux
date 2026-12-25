// Under words a bot saved in a conversation that had read a folder the owner
// connected: which folder, and the owner's one press that says these words are
// not private (shared/botSavedFrom.ts). Nothing under any other words. A press
// can be taken back while the line is there; it also ends the line under words
// that the bot saved while it only remembered these.
// SavedElsewhereList: under a bot's notes, its other words from a folder.
import { useEffect, useState } from 'react';
import type { SavedElsewhere, SavedFromBridge } from '../../../shared/botSavedFrom';
import { FOCUS_RING } from '../focusRing';
import { getFactoryBotPort } from '../Room/factoryPorts';

type T = (key: string, vars?: Record<string, string | number>) => string;

function bridge(): SavedFromBridge | null {
  return (globalThis as { electronAPI?: { factory?: { savedFrom?: SavedFromBridge } } }).electronAPI?.factory?.savedFrom ?? null;
}

const nameOf = (folder: string): string => folder.split(/[\\/]/).filter(Boolean).pop() ?? folder;

export function SavedFromLine({ botId, texts, t, disabled = false, label }: {
  botId: string;
  texts: ReadonlyArray<string | null | undefined>;
  t: T;
  disabled?: boolean;
  /** What the words are, where they are not shown above; goes with the line. */
  label?: string;
}): React.ReactElement | null {
  const [folders, setFolders] = useState<string[] | null>(null);
  const [pressed, setPressed] = useState(false);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const words = JSON.stringify(texts.filter((x): x is string => !!x));
  useEffect(() => {
    let live = true;
    setPressed(false);
    setFailed(false);
    setFolders(null);
    const read = (): void => {
      void bridge()?.read({ botId, texts: JSON.parse(words) as string[] }).then((r) => { if (live) setFolders(r.ok ? r.folders : null); }, () => undefined);
    };
    read();
    const off = getFactoryBotPort().subscribe(read);
    return () => { live = false; off(); };
  }, [botId, words]);
  const b = bridge();
  // Private again by another line's Undo: as if this one was never pressed.
  const undo = pressed && !folders;
  if (!b || (!folders && !undo)) return null;
  const press = async (isPrivate: boolean): Promise<void> => {
    setBusy(true);
    const r = await b.set({ botId, texts: JSON.parse(words) as string[], private: isPrivate }).catch(() => ({ ok: false }));
    setFailed(!r.ok);
    if (r.ok) {
      setPressed(!isPrivate);
      const now = await b.read({ botId, texts: JSON.parse(words) as string[] }).catch(() => null);
      if (now?.ok) setFolders(now.folders);
    }
    setBusy(false);
  };
  const names = (folders ?? []).map(nameOf).join(', ');
  const said = undo ? t('bots.savedFrom.done') : names ? t((folders ?? []).length > 1 ? 'bots.savedFrom.folders' : 'bots.savedFrom.folder', { folders: names }) : t('bots.savedFrom.unknown');
  return (
    <p data-saved-from={undo ? 'done' : 'folder'} title={undo ? undefined : folders?.join('\n')} className="text-[11px] text-[var(--text-muted)]">
      {label && <span className="block break-words text-[12px] text-[var(--text-main)]">{label}</span>}
      <span className="break-words">{said}</span>
      {' · '}
      <button type="button" data-saved-from-act={undo ? 'undo' : 'not-private'} disabled={busy || disabled} title={undo ? undefined : t('bots.savedFrom.notPrivateTitle')} onClick={() => void press(undo)} className={`rounded-[4px] underline hover:text-[var(--text-main)] disabled:opacity-50 ${FOCUS_RING}`}>
        {t(undo ? 'bots.savedFrom.undo' : 'bots.savedFrom.notPrivate')}
      </button>
      {failed && <span role="alert" className="text-[var(--accent-red)]">{` ${t('bots.savedFrom.failed')}`}</span>}
    </p>
  );
}

export function SavedElsewhereList({ botId, t, disabled = false }: { botId: string; t: T; disabled?: boolean }): React.ReactElement | null {
  const [list, setList] = useState<SavedElsewhere[]>([]);
  useEffect(() => {
    let live = true;
    // One that was pressed stays, with its Undo, until this is opened again.
    const read = (): void => {
      void bridge()?.elsewhere(botId).then((now) => { if (live) setList((had) => [...had.filter((x) => !now.some((n) => sameAs(n, x))), ...now]); }, () => undefined);
    };
    setList([]);
    read();
    const off = getFactoryBotPort().subscribe(read);
    return () => { live = false; off(); };
  }, [botId]);
  if (list.length === 0) return null;
  return (
    <div data-saved-elsewhere>
      <span className="text-[var(--text-muted)]">{t('bots.savedFrom.elsewhere')}</span>
      {[...list].sort((a, b) => keyOf(a).localeCompare(keyOf(b))).map((x) => (
        <SavedFromLine key={keyOf(x)} botId={botId} texts={x.texts} t={t} disabled={disabled} label={t(`bots.savedFrom.kind.${x.kind}`, { title: x.title })} />
      ))}
    </div>
  );
}

const keyOf = (x: SavedElsewhere): string => JSON.stringify([x.kind, x.texts]);
const sameAs = (a: SavedElsewhere, b: SavedElsewhere): boolean => keyOf(a) === keyOf(b);
