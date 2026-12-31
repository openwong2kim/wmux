// ─── A change a bot proposes in connected folders ──────────────────────────
//
// Under a `folder_change` card (the room dock and a Bots conversation alike)
// and in Settings › Bots, from the change main holds (shared/
// botFolderChange.ts), never from the card's text. In this order: that outside
// text or a routine was involved; every step, by the folder it goes to, with whole paths,
// what does not show in a name written out, a program and a name that looks
// like one already there said; the bot's reason last, as the bot's words. Then
// Deny and Approve, which sends back the hash of what is shown; for one that
// stopped, Put back and Finish; for a done one, Undo. Putting back works while
// the bots are paused too. A file is shown in its folder, never opened.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { FolderChangeAnswer, FolderChangeOpen, FolderChangeReason, FolderChangeStepView, FolderChangeView } from '../../../shared/botFolderChange';
import { APPLIER_BIG_MB } from '../../../shared/botFolderChange';
import type { RoomCard } from '../../../shared/room';
import Button from '../ui/Button';
import { FOCUS_RING } from '../focusRing';
import { formatCardTime } from './roomFormat';

type T = (key: string, vars?: Record<string, string | number>) => string;
type Simple = { ok: true } | { ok: false; error: string };

export interface FolderChangePort {
  get(id: string): Promise<FolderChangeAnswer>;
  approve(req: { id: string; hash: string }): Promise<FolderChangeAnswer>;
  deny(id: string): Promise<FolderChangeAnswer>;
  finish(id: string): Promise<FolderChangeAnswer>;
  putBack(id: string): Promise<FolderChangeAnswer>;
  release(id: string): Promise<FolderChangeAnswer>;
  show(req: { id: string; step: number }): Promise<Simple>;
  open(): Promise<FolderChangeOpen>;
  dismiss(id: string): Promise<Simple>;
}

export function folderChangePort(): FolderChangePort | null {
  return (globalThis as { electronAPI?: { factory?: { folderChange?: FolderChangePort } } }).electronAPI?.factory?.folderChange ?? null;
}

/** A name or path with what does not show written out. Pure. */
// eslint-disable-next-line no-misleading-character-class
export function plainName(s: string): string {
  return s.replace(/[\p{C}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}\u2800]|(?! )\p{Zs}| (?= |$|[\\/])|(?<=^|[\\/]) /gu, (c) => `[U+${(c.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}]`);
}

/** plainName inside a sentence: what it holds does not turn the words around it
 *  (as <bdi> does for a name alone). */
const inWords = (s: string): string => `\u2068${plainName(s)}\u2069`;

/** The reasons that have words here; any other is said as main says it, in
 *  English. */
const WORDED: ReadonlySet<string> = new Set([
  'timeout', 'gone', 'volume', 'link', 'not-folder', 'package', 'missing', 'not-file',
  'hard-link', 'not-downloaded', 'downloading', 'open', 'taken', 'changed', 'aside', 'records',
  'no-trash', 'big-for-trash', 'locked', 'beside', 'no-room', 'trash-newer', 'not-in-trash', 'trash-closed',
  'ENOSPC', 'EROFS', 'EBUSY', 'ended', 'wmux-ended', 'journal', 'off', 'disconnected',
  'folders-changed', 'no-search', 'not-shown', 'no-card', 'not-waiting', 'look-again', 'unfinished', 'busy',
  'drive-waits', 'nothing-to-finish', 'being-put-back', 'nothing-to-put-back', 'nothing-to-delete', 'copy-stays', 'not-saved',
]);

/** Why something was not done. `own`: the file it is said under. Pure. */
export function reasonText(t: T, r: FolderChangeReason | undefined, english: string, own?: string): string {
  const code = r && (r.code === 'EACCES' || r.code === 'EPERM' ? 'denied' : WORDED.has(r.code) ? r.code : null);
  if (!r || !code) return plainName(english);
  const words = t(`room.folderChange.why.${code}`, { mb: APPLIER_BIG_MB });
  return [r.at, r.name].filter((n, i, all): n is string => !!n && n !== own && all.indexOf(n) === i && r.code !== 'gone').map((n) => `${inWords(n)}: `).join('') + words;
}

const nameOf = (p: string): string => p.slice(Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\')) + 1);

/** The file's ending as a word, or null. Pure. */
export function endingOf(name: string): string | null {
  const dot = name.lastIndexOf('.');
  return dot > 0 && dot < name.length - 1 ? plainName(name.slice(dot + 1).toUpperCase()) : null;
}

export function sizeText(bytes: number): string {
  if (bytes < 1000) return `${bytes} B`;
  const [n, unit] = bytes < 999_500 ? [bytes / 1000, 'KB'] : [bytes / 1_000_000, 'MB'];
  return `${n < 10 ? Math.round(n * 10) / 10 : Math.round(n)} ${unit}`;
}

/** The steps by the folder they go to, in order; those for the Trash by the
 *  folder they are in, after the rest. Pure. */
export function stepGroups(steps: readonly FolderChangeStepView[]): Array<{ folder: string; isNew: boolean; trash: boolean; rows: Array<{ step: FolderChangeStepView; index: number }> }> {
  const out = new Map<string, { folder: string; isNew: boolean; trash: boolean; rows: Array<{ step: FolderChangeStepView; index: number }> }>();
  steps.forEach((step, index) => {
    const trash = step.op === 'trash';
    const key = `${trash ? 'trash' : 'stay'}:${step.to.slice(0, step.to.length - nameOf(step.to).length)}`;
    const g = out.get(key) ?? { folder: step.toFolder, isNew: step.newFolder, trash, rows: [] };
    g.rows.push({ step, index });
    out.set(key, g);
  });
  return [...out.values()].sort((a, b) => Number(a.trash) - Number(b.trash));
}

function StepRow({ step, t, onShow }: { step: FolderChangeStepView; t: T; onShow?: () => void }): React.ReactElement {
  const name = nameOf(step.to);
  const was = nameOf(step.from);
  const facts = [
    step.op === 'trash' ? t('room.folderChange.toTrash') : step.op === 'put' ? t('room.folderChange.new') : t('room.folderChange.movedFrom', { folder: inWords(step.fromFolder) }),
    ...(was !== name ? [t(step.op === 'put' ? 'room.folderChange.copyOf' : 'room.folderChange.was', { name: inWords(step.op === 'put' ? step.from : was) })] : []),
    endingOf(name) ?? t('room.folderChange.noEnding'),
    sizeText(step.size),
  ];
  const line = 'text-[11px] text-[var(--text-muted)] break-words';
  const flag = 'text-[11px] text-[var(--text-main)] break-words';
  return (
    <li data-folder-step={step.op} className="flex items-start gap-3 py-1">
      <div className="min-w-0 flex-1">
        <div data-folder-step-name className="break-all font-mono text-[12px] text-[var(--text-main)]"><bdi>{plainName(name)}</bdi></div>
        <div className={line}>{facts.join(' · ')}</div>
        {step.runs && <div data-folder-step-runs className={flag}>{t('room.folderChange.runs')}</div>}
        {step.alike && <div data-folder-step-alike className={flag}>{t(step.newFolder ? 'room.folderChange.alikeFolder' : 'room.folderChange.alike', { name: inWords(step.alike) })}</div>}
        {step.moreNames && !step.alike && <div className={line}>{t('room.folderChange.moreNames')}</div>}
        {step.outside && <div data-folder-step-outside className={line}>{t('room.folderChange.stepOutside')}</div>}
        {step.why && <div data-folder-step-why className="break-words text-[11px] text-[var(--accent-red)]">{reasonText(t, step.whyCode, step.why, name)}</div>}
      </div>
      {onShow && (
        <button type="button" data-testid="folder-step-show" aria-label={t('room.folderChange.showOf', { name: plainName(name) })} onClick={onShow} className={`shrink-0 text-[11px] text-[var(--text-muted)] hover:text-[var(--text-main)] ${FOCUS_RING}`}>
          {t('room.folderChange.show')}
        </button>
      )}
    </li>
  );
}

/** One change, whole, with what the owner can do now. */
export function FolderChangeBody({ change: v, t, port, readOnly = false, onChange }: {
  change: FolderChangeView;
  t: T;
  port: FolderChangePort | null;
  /** The bots are paused: nothing new is approved or gone on with. */
  readOnly?: boolean;
  onChange: (v: FolderChangeView) => void;
}): React.ReactElement {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (ask: () => Promise<FolderChangeAnswer | Simple>): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const r = await ask();
      if (!r.ok) setError(reasonText(t, 'code' in r && r.code ? { code: r.code } : undefined, r.error));
      else if ('change' in r) onChange(r.change);
    } catch {
      setError(t('room.folderChange.failed'));
    } finally {
      setBusy(false);
    }
  };
  const said = 'text-[12px] text-[var(--text-sub)]';
  const button = (key: string, variant: 'primary' | 'secondary' | 'dangerTinted', ask: () => Promise<FolderChangeAnswer>): React.ReactElement => (
    <Button size="sm" variant={variant} disabled={busy} data-testid={`folder-change-${key}`} onClick={() => void run(ask)}>{t(`room.folderChange.${key}`)}</Button>
  );
  // Said above the list: a step far down in it is not on the screen.
  const runs = v.steps.filter((s) => s.runs).length;
  const alike = v.steps.filter((s) => s.alike).length;
  const trash = v.steps.filter((s) => s.op === 'trash').length;
  // Why is said under the file already.
  const at = v.steps.some((s) => s.why && nameOf(s.to) === v.messageCode?.at) ? v.messageCode?.at : undefined;
  const unseen = v.steps.filter((s) => s.unseen);
  // Once for all of them: without Full Disk Access it is so for every file.
  const kinds = (['copy', 'gone'] as const).map((u) => ({ u, n: unseen.filter((s) => s.unseen === u).length })).filter((k) => k.n > 0);
  const notSeen = kinds.map(({ u, n }) => <p key={u} data-folder-change-unseen={u} className="text-[12px] text-[var(--text-muted)]">{kinds.length > 1 ? t('room.folderChange.unseen.some', { count: n, total: unseen.length, text: t(`room.folderChange.unseen.${u}`) }) : t(`room.folderChange.unseen.${u}`)}</p>);
  const copies = v.steps.reduce((n, s) => n + (s.unseen === 'copy' ? s.size : 0), 0);
  const settled = v.state === 'denied' || v.state === 'expired' || v.state === 'replaced' || v.state === 'refused' || v.state === 'undone';
  return (
    <div data-folder-change={v.id} data-folder-change-state={v.state} className="mt-1.5 flex min-w-0 flex-col gap-1.5">
      {v.outside && <p data-folder-change-outside className="text-[12px] text-[var(--text-main)]">{t(`room.folderChange.outside.${v.why ?? 'both'}`)}</p>}
      {(runs > 0 || alike > 0 || trash > 0) && (
        <p data-folder-change-counts className="text-[12px] text-[var(--text-main)]">
          {[...(trash > 0 ? [t('room.folderChange.countTrash', { count: trash })] : []), ...(runs > 0 ? [t('room.folderChange.countRuns', { count: runs })] : []), ...(alike > 0 ? [t('room.folderChange.countAlike', { count: alike })] : [])].join(' · ')}
        </p>
      )}
      {v.synced && <p data-folder-change-synced className="text-[12px] text-[var(--text-main)]">{t('room.folderChange.synced')}</p>}
      <div role="region" aria-label={t('room.folderChange.steps', { count: v.steps.length })} tabIndex={0} className={`max-h-[320px] overflow-y-auto pr-3 ${FOCUS_RING}`}>
        {stepGroups(v.steps).map((g) => (
          <section key={`${g.folder}:${g.trash}`} data-folder-change-group={g.trash ? 'trash' : 'stay'} className="mb-1.5">
            <div className="break-all font-mono text-[11px] text-[var(--text-sub)]">
              <bdi>{plainName(g.folder)}</bdi>
              {g.trash && <span className="font-sans text-[var(--text-main)]">{` · ${t('room.folderChange.toTrash')}`}</span>}
              {g.isNew && <span className="font-sans text-[var(--text-muted)]">{` · ${t('room.folderChange.newFolder')}`}</span>}
            </div>
            <ul className="m-0 list-none divide-y divide-[var(--line)] p-0">
              {g.rows.map(({ step, index }) => (
                <StepRow key={index} step={step} t={t} {...(port && (step.op === 'trash' ? !step.done : step.done || (step.op === 'move' && !settled)) ? { onShow: () => void run(() => port.show({ id: v.id, step: index })) } : {})} />
              ))}
            </ul>
          </section>
        ))}
      </div>
      {v.reason && <p data-folder-change-reason className="break-words text-[12px] text-[var(--text-muted)]">{t('room.folderChange.reason', { reason: v.reason })}</p>}
      {v.state === 'pending' && port && !readOnly && (
        <div className="flex flex-wrap items-center gap-1.5">
          {button('deny', 'dangerTinted', () => port.deny(v.id))}
          {button('approve', 'primary', () => port.approve({ id: v.id, hash: v.hash }))}
        </div>
      )}
      {(v.state === 'applying' || v.state === 'undoing') && <p role="status" className={said}>{t(`room.folderChange.state.${v.state}`)}</p>}
      {v.state === 'stopped' && (
        <>
          <p data-folder-change-message className="break-words text-[12px] text-[var(--accent-red)]">{at ? t('room.folderChange.state.stoppedAt', { name: inWords(at) }) : t('room.folderChange.state.stopped', { reason: v.messageCode ? reasonText(t, v.messageCode, v.message ?? '') : `${plainName(v.message ?? '')}.` })}</p>
          {notSeen}
          {port && (
            <div className="flex flex-wrap items-center gap-1.5">
              {button('putBack', 'secondary', () => port.putBack(v.id))}
              {v.canFinish && !readOnly && button('finish', 'secondary', () => port.finish(v.id))}
            </div>
          )}
        </>
      )}
      {v.state === 'applied' && (
        <>
          <p data-folder-change-message className={v.message ? 'text-[12px] text-[var(--text-sub)]' : 'text-[12px] text-[var(--accent-green)]'}>
            {v.message ? t('room.folderChange.state.part', { count: v.steps.filter((s) => s.done).length, total: v.steps.length }) : t('room.folderChange.state.applied')}
          </p>
          {notSeen}
          {port && (
            <div className="flex flex-wrap items-center gap-1.5">
              {button('undo', 'secondary', () => port.putBack(v.id))}
              {kinds.some((k) => k.u === 'copy') && <Button size="sm" variant="ghost" disabled={busy} data-testid="folder-change-release" onClick={() => void run(() => port.release(v.id))}>{t('room.folderChange.release', { size: sizeText(copies) })}</Button>}
              <span className="min-w-0 flex-1 text-[11px] text-[var(--text-muted)]">{t(trash > 0 ? kinds.some((k) => k.u === 'gone') ? 'room.folderChange.undoHintGone' : 'room.folderChange.undoHintTrash' : 'room.folderChange.undoHint', { until: formatCardTime(v.undoUntil ?? 0) })}</span>
            </div>
          )}
        </>
      )}
      {settled && <p data-folder-change-message className="break-words text-[12px] text-[var(--text-muted)]">{t(`room.folderChange.state.${v.state}`)}{(v.state === 'refused' || v.state === 'expired') && v.message ? ` ${reasonText(t, v.messageCode, v.message)}` : ''}</p>}
      {error && <p role="alert" className="break-words text-[11px] text-[var(--accent-red)]">{error}</p>}
    </div>
  );
}

export function FolderChangeAnswers({ card, t, readOnly = false, port = folderChangePort() }: {
  card: RoomCard;
  t: T;
  readOnly?: boolean;
  /** Tests. */
  port?: FolderChangePort | null;
}): React.ReactElement | null {
  const id = card.refs?.folderChangeId;
  const [change, setChange] = useState<FolderChangeView | null>(null);
  const [gone, setGone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [again, setAgain] = useState(0);
  const asked = useRef(0);
  // Read again whenever main changes the card.
  const mark = `${card.state ?? ''}:${card.changedSeq ?? card.seq}`;
  useEffect(() => {
    if (!port || !id) return;
    const n = ++asked.current;
    port.get(id).then((r) => {
      if (n !== asked.current) return;
      if (r.ok) setChange(r.change);
      setGone(!r.ok && r.gone === true);
      setError(!r.ok && !r.gone ? r.error : null);
    }, () => { if (n === asked.current) setError(t('room.folderChange.failed')); });
    // `t` words a failure only.
  }, [port, id, mark, again]);
  const took = useCallback((v: FolderChangeView) => { asked.current += 1; setChange(v); }, []);
  if (!id) return null;
  if (gone) return <p data-folder-change-gone className="mt-1 text-[12px] text-[var(--text-muted)]">{t('room.folderChange.gone')}</p>;
  if (error) {
    return (
      <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
        <p role="alert" className="min-w-0 break-words text-[12px] text-[var(--accent-red)]">{error}</p>
        <Button size="sm" variant="secondary" data-testid="folder-change-again" onClick={() => setAgain((n) => n + 1)}>{t('room.folderChange.again')}</Button>
      </div>
    );
  }
  return change ? <FolderChangeBody change={change} t={t} port={port} readOnly={readOnly} onChange={took} /> : null;
}

/** Settings › Bots: what needs the owner and has no other place: a change that
 *  stopped or was taken back in part, a done one of a removed bot, and records
 *  that cannot be read. Nothing when there is none. */
export function FolderChangesOpen({ t, wrap, port = folderChangePort() }: { t: T; wrap: (children: React.ReactNode) => React.ReactElement; port?: FolderChangePort | null }): React.ReactElement | null {
  const [open, setOpen] = useState<Extract<FolderChangeOpen, { ok: true }> | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const read = useCallback(() => {
    port?.open().then((r) => { if (r?.ok) setOpen(r); }, () => undefined);
  }, [port]);
  useEffect(read, [read]);
  if (!open || open.changes.length + open.unreadable.length === 0) return null;
  const dismiss = (id: string): void => {
    setFailed(null);
    port?.dismiss(id).then((r) => { if (r.ok) read(); else setFailed(r.error); }, () => setFailed(t('room.folderChange.failed')));
  };
  return wrap(
    <div className="flex min-w-0 flex-col gap-3" data-folder-changes-open>
      {open.changes.map((c) => (
        <div key={c.id} className="min-w-0">
          <div className="text-[12px] text-[var(--text-main)]">{t('room.folderChange.of', { bot: c.bot ?? t('room.folderChange.removedBot'), when: formatCardTime(c.at) })}</div>
          <FolderChangeBody change={c} t={t} port={port} onChange={(v) => { setOpen({ ...open, changes: open.changes.map((o) => (o.id === v.id ? { ...v, bot: o.bot } : o)) }); }} />
        </div>
      ))}
      {open.unreadable.map((u) => (
        <div key={u.id} data-folder-change-unreadable={u.id} className="flex items-start gap-3 text-[12px]">
          <div className="min-w-0 flex-1">
            <div className="text-[var(--text-main)]">{t('room.folderChange.unreadable')}</div>
            <div className="break-all font-mono text-[11px] text-[var(--text-muted)]">{u.path}</div>
          </div>
          <Button size="sm" variant="secondary" data-testid="folder-change-dismiss" onClick={() => dismiss(u.id)}>{t('room.folderChange.dismiss')}</Button>
        </div>
      ))}
      {failed && <p role="alert" className="text-[11px] text-[var(--accent-red)]">{failed}</p>}
    </div>,
  );
}
