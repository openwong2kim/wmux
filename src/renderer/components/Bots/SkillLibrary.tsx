// ─── The owner's own skills: read, keep, give, remove ───────────────────────
//
// A Dialog over main's store (main/factory/skillLibrary.ts). Add a folder and
// Add a file open main's own dialog; what was read is shown with what changed
// on the way, and Keep puts it in the list. No bot has it then: Give to bots
// opens the skill window (SkillWindow.tsx), which shows it whole.
import { useCallback, useEffect, useRef, useState } from 'react';
import { SKILL_LIMITS, type LibrarySkillView, type SkillDraftView, type SkillKeepRequest, type SkillKeepResult, type SkillLibraryResult, type SkillPickRequest, type SkillPickResult } from '../../../shared/botSkill';
import { FOCUS_RING } from '../focusRing';
import Button from '../ui/Button';
import Dialog, { DialogBody, DialogFooter, DialogHeader } from '../ui/Dialog';
import { InlineConfirm } from './InlineConfirm';
import { SkillFileReader, SkillWindow, type SkillWindowPort } from './SkillWindow';

type T = (key: string, vars?: Record<string, string | number>) => string;

export interface SkillLibraryPort {
  library(): Promise<SkillLibraryResult>;
  libraryPick(req: SkillPickRequest): Promise<SkillPickResult>;
  libraryKeep(req: SkillKeepRequest): Promise<SkillKeepResult>;
  libraryRemove(id: string): Promise<SkillLibraryResult>;
}

/** The main window's bridge, or null where there is none. */
export function skillLibraryPort(): SkillLibraryPort | null {
  const s = (globalThis as { electronAPI?: { factory?: { skills?: Partial<SkillLibraryPort> } } }).electronAPI?.factory?.skills;
  return s?.library && s.libraryPick && s.libraryKeep && s.libraryRemove ? { library: s.library, libraryPick: s.libraryPick, libraryKeep: s.libraryKeep, libraryRemove: s.libraryRemove } : null;
}

/** What changed on the way in, and what is worth a look, one line each. Pure. */
export function draftNotes(d: SkillDraftView, t: T): string[] {
  const k = (key: string, vars?: Record<string, string | number>) => t(`bots.skillLibrary.${key}`, vars);
  // Names come from the folder: in quotes, they do not read as our words.
  const q = (name: string) => `"${name}"`;
  const list = (xs: string[], more = 0) => [...xs, ...(more > 0 ? [k('more', { n: more })] : [])].join(', ');
  return [
    ...(d.replaces ? [k('replaces', { version: d.replaces })] : []),
    ...(d.leftOut.length > 0 ? [k('leftOut', { files: list(d.leftOut.map((f) => `${q(f.file)} (${k(`why.${f.why}`)}${f.bytes ? `, ${Math.ceil(f.bytes / 1024)} KB` : ''})`), d.more.leftOut) })] : []),
    ...(d.partly ? [k('partly')] : []),
    ...(d.scripts ? [k('scripts')] : []),
    ...(d.renamed.length > 0 ? [k('renamed', { files: list(d.renamed.map((r) => `${q(r.from)} → ${q(r.to)}`)) })] : []),
    ...(d.named.length > 0 ? [k('named', { files: list(d.named.map(q), d.more.named) })] : []),
    ...(d.lines.length > 0 ? [k('lines', { lines: list(d.lines.map((l) => k(`line.${l.kind}`, { file: q(l.file), line: l.line })), d.more.lines) })] : []),
    ...(d.hidden > 0 ? [k('hidden', { n: d.hidden })] : []),
    ...(d.asks ? [k('asks', { tools: q(d.asks) })] : []),
    ...(d.dropped.length > 0 ? [k('dropped', { keys: list(d.dropped.map(q)) })] : []),
    ...(d.license ? [k('license', { license: q(d.license) })] : []),
  ];
}

/** `page`: the list stands in the Skills page instead of a dialog of its own,
 *  and `holders` says which bots have a skill of that name. */
export function SkillLibraryDialog({ port, window: windowPort, t, onClose, page }: { port: SkillLibraryPort; window: SkillWindowPort; t: T; onClose: () => void; page?: { holders: (name: string) => string | null } }): React.ReactElement {
  const doneRef = useRef<HTMLButtonElement>(null);
  const inFlight = useRef(false);
  const [skills, setSkills] = useState<LibrarySkillView[] | null>(null);
  const [unread, setUnread] = useState(0);
  const [draft, setDraft] = useState<SkillDraftView | null>(null);
  const [description, setDescription] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);
  const [giving, setGiving] = useState<string | null>(null);
  const run = useCallback(<R extends { ok: boolean }>(call: () => Promise<R>, then: (r: Extract<R, { ok: true }>) => void) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    call().then((r) => {
      if (r.ok) then(r as Extract<R, { ok: true }>);
      else if (!('cancelled' in r)) setError((r as unknown as { error: string }).error);
    }, () => setError(t('bots.skillLibrary.failed'))).finally(() => {
      inFlight.current = false;
      setBusy(false);
    });
  }, []);
  useEffect(() => { run(() => port.library(), (r) => { setSkills(r.skills); setUnread(r.unread ?? 0); }); }, []);
  const pick = (what: SkillPickRequest['what']) => run(() => port.libraryPick({ what }), (r) => { setDraft(r.draft); setDescription(r.draft.description); });
  const keep = (d: SkillDraftView) => run(async () => {
    const kept = await port.libraryKeep({ token: d.token, description });
    return kept.ok ? port.library() : kept;
  }, (r) => { setSkills(r.skills); setDraft(null); });
  const note = 'm-0 text-[12px] text-[var(--text-sub)]';
  const giveWindow = giving && <SkillWindow req={{ kind: 'library', id: giving }} port={windowPort} t={t} onClose={() => setGiving(null)} />;
  let draftDialog: React.ReactElement | null = null;
  if (draft) {
    const cut = draft.described.length > SKILL_LIMITS.DESCRIPTION_MAX;
    const fits = description.trim().length > 0 && description.length <= SKILL_LIMITS.DESCRIPTION_MAX;
    draftDialog = (
      <Dialog key="draft" width={640} onClose={() => setDraft(null)} closeOnEscape={!busy} data-testid="skill-draft">
        <DialogHeader title={t('bots.skillLibrary.keepTitle', { skill: draft.name, version: draft.version })} description={t('bots.skillWindow.says', { text: draft.described })} />
        <DialogBody>
          <div className="flex flex-col gap-3">
            {error && <p role="alert" className="m-0 text-[12px] text-[var(--accent-red)]">{error}</p>}
            <p className={note}>{t('bots.skillWindow.source', { source: draft.source })} {t('bots.skillLibrary.givesNone')}</p>
            {draftNotes(draft, t).length > 0 && (
              <ul data-testid="skill-draft-notes" className="m-0 flex list-disc flex-col gap-1 pl-4 text-[12px] text-[var(--text-sub)]">
                {draftNotes(draft, t).map((n) => <li key={n} className="break-words">{n}</li>)}
              </ul>
            )}
            {cut && (
              <label className="flex flex-col gap-1 text-[12px] text-[var(--text-sub)]">
                {t('bots.skillLibrary.shorten', { max: SKILL_LIMITS.DESCRIPTION_MAX, n: description.length })}
                <textarea data-testid="skill-draft-description" rows={4} value={description} disabled={busy} aria-invalid={!fits} onChange={(e) => setDescription(e.target.value)} className="ui-input resize-y" />
              </label>
            )}
            <SkillFileReader files={draft.files} t={t} />
          </div>
        </DialogBody>
        <DialogFooter>
          <Button size="md" variant="ghost" data-testid="skill-draft-back" disabled={busy} onClick={() => { setError(null); setDraft(null); }}>{t('room.hq.cancel')}</Button>
          <Button size="md" variant="primary" data-testid="skill-draft-keep" disabled={busy || !fits} onClick={() => keep(draft)}>{t('bots.skillLibrary.keep')}</Button>
        </DialogFooter>
      </Dialog>
    );
  }
  // While a dialog is open on the page, its error stands in the dialog.
  const list = (
    <>
      {error && !draft && <p role="alert" className="m-0 mb-3 text-[12px] text-[var(--accent-red)]">{error}</p>}
      {skills?.length === 0 && <p className="m-0 text-[12px] text-[var(--text-muted)]">{t('bots.skillLibrary.empty')}</p>}
      {unread > 0 && <p data-testid="library-unread" className="m-0 mb-3 text-[12px] text-[var(--text-sub)]">{t('bots.skillLibrary.unread', { n: unread })}</p>}
      <ul className="m-0 flex list-none flex-col gap-3 p-0">
        {(skills ?? []).map((s) => (
          <li key={s.id} data-library-skill={s.name} className="flex flex-col gap-1.5">
            <div className="flex items-start gap-3">
              <div className="min-w-0 flex-1">
                <p className="m-0 text-[13px] text-[var(--text-main)]">{s.name}<span className="text-[12px] text-[var(--text-muted)]">{` · ${s.version} · ${t('bots.skillLibrary.from', { source: s.source })}`}</span></p>
                <p className="m-0 line-clamp-2 text-[12px] text-[var(--text-sub)]">{s.description}</p>
                {page?.holders(s.name) && <p className="m-0 text-[12px] text-[var(--text-muted)]">{page.holders(s.name)}</p>}
              </div>
              <Button size="sm" variant="secondary" data-testid={`library-give-${s.name}`} disabled={busy} aria-haspopup="dialog" onClick={() => setGiving(s.id)}>{t('bots.skillLibrary.give')}</Button>
              <button type="button" data-testid={`library-remove-${s.name}`} disabled={busy} aria-label={t('bots.skillLibrary.removeNamed', { skill: s.name })} onClick={() => setRemoving(s.id)} className={`shrink-0 py-1 text-[11px] text-[var(--text-muted)] hover:text-[var(--text-main)] disabled:opacity-50 ${FOCUS_RING}`}>{t('bots.memory.remove')}</button>
            </div>
            {removing === s.id && (
              <InlineConfirm text={t('bots.skillLibrary.removeText')} confirmLabel={t('bots.memory.remove')} cancelLabel={t('room.hq.cancel')} busy={busy} testId="library-remove"
                onConfirm={() => run(() => port.libraryRemove(s.id), (r) => { setSkills(r.skills); setRemoving(null); })} onCancel={() => setRemoving(null)} />
            )}
          </li>
        ))}
      </ul>
    </>
  );
  const add = (
    <>
      <Button size="md" variant="secondary" data-testid="library-add-folder" disabled={busy} onClick={() => pick('folder')}>{t('bots.skillLibrary.addFolder')}</Button>
      <Button size="md" variant="secondary" data-testid="library-add-file" disabled={busy} onClick={() => pick('file')}>{t('bots.skillLibrary.addFile')}</Button>
    </>
  );
  if (page) return <>{list}<div className="flex flex-wrap gap-2">{add}</div>{giveWindow}{draftDialog}</>;
  if (giveWindow) return giveWindow;
  if (draftDialog) return draftDialog;
  return (
    <Dialog key="list" width={640} onClose={onClose} initialFocusRef={doneRef} data-testid="skill-library">
      <DialogHeader title={t('bots.skillLibrary.title')} description={t('bots.skillLibrary.hint')} />
      <DialogBody>
        {list}
      </DialogBody>
      <DialogFooter>
        {add}
        <Button ref={doneRef} size="md" variant="primary" data-testid="library-done" onClick={onClose}>{t('bots.memoryHistory.done')}</Button>
      </DialogFooter>
    </Dialog>
  );
}
