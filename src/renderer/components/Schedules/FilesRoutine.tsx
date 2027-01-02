// ─── A routine that new files start ────────────────────────────────────────
//
// The owner's form for a routine that runs when new files come into one of a
// bot's connected folders (main/factory/fileWatch.ts), and what the routine's
// page says of it: what came while nobody looked, with the button that starts
// it, why the folder cannot be looked at, and what such a run may do.
import { useEffect, useState, useRef } from 'react';
import type { BotRoutine, RoutineOwnerSetParams } from '../../../shared/botRoutine';
import type { BotConnectedView, ConnectedFolderView } from '../../../shared/botConnectedFolder';
import { ROUTINE_LIMITS } from '../../../shared/botRoutine';
import { useT } from '../../hooks/useT';
import Button from '../ui/Button';
import Field from '../ui/Field';
import Input from '../ui/Input';
import Select from '../ui/Select';
import TextArea from '../ui/TextArea';
import { deriveName } from './scheduleModel';

interface FilesBridge {
  listBots?: () => Promise<{ bots: Array<{ bot: { id: string; name: string } }> }>;
  onBotEvent?: (cb: () => void) => () => void;
  connected?: { list: (botId: string) => Promise<BotConnectedView> };
  routineSet?: (params: RoutineOwnerSetParams) => Promise<{ ok: true; id: string } | { ok: false; message: string }>;
}

const bridge = (): FilesBridge | null => (globalThis as { electronAPI?: { factory?: FilesBridge } }).electronAPI?.factory ?? null;

export interface FolderBot { id: string; name: string; folders: ConnectedFolderView[] }

/** The bots with a connected folder. Empty while unread, or without the bridge. */
export function useFolderBots(): FolderBot[] {
  return useReadOnBotEvents<FolderBot[]>(() => {
    const b = bridge();
    return !!b?.listBots && !!b.connected && !!b.routineSet;
  }, async () => {
    const b = bridge();
    const rows = (await b?.listBots?.())?.bots ?? [];
    const all = await Promise.all(rows.map(async ({ bot }) => {
      const v = await b?.connected?.list(bot.id).catch(() => null);
      return { id: bot.id, name: bot.name, folders: v?.ok && v.available ? v.folders : [] };
    }));
    return all.filter((x) => x.folders.length > 0);
  }) ?? NONE;
}
const NONE: FolderBot[] = [];

/** What `read` gives, read again on bot events; null until it was read, and
 *  where the window cannot (`can`). */
export function useReadOnBotEvents<T>(can: () => boolean, read: () => Promise<T>): T | null {
  const [got, setGot] = useState<T | null>(null);
  const reader = useRef({ can, read });
  useEffect(() => {
    if (!reader.current.can()) return undefined;
    let alive = true;
    let latest = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const load = async () => {
      const mine = ++latest;
      try {
        const next = await reader.current.read();
        if (alive && mine === latest) setGot(next);
      } catch {
        /* What is shown stays; the next event reads again. */
      }
    };
    void load();
    const off = bridge()?.onBotEvent?.(() => {
      timer ??= setTimeout(() => { timer = null; void load(); }, 250);
    });
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
      off?.();
    };
  }, []);
  return got;
}

/** "pdf, .JPG" as ['pdf', 'jpg']; null: something in it is no file ending, "." and "*." too. */
export function parseEndings(text: string): string[] | null {
  const all = text.split(/[\s,;]+/).filter(Boolean).map((e) => e.replace(/^\*?\./, '').toLowerCase());
  return all.length <= 20 && all.every((e) => /^[a-z0-9]{1,12}$/.test(e)) ? [...new Set(all)] : null;
}

/** Make one (`at`: with this bot and folder chosen), or change `original` (one
 *  the owner wrote). */
export function FilesRoutineEditor({ bots, original, at, onClose, onSaved }: {
  bots: FolderBot[];
  at?: { botId: string; folder: string };
  original: BotRoutine | null;
  onClose: () => void;
  onSaved: (id: string) => void;
}): React.ReactElement {
  const t = useT();
  const had = original?.schedule.kind === 'files' ? original.schedule : null;
  const [botId, setBotId] = useState(original?.botId ?? at?.botId ?? (bots.length === 1 ? bots[0].id : ''));
  const [folder, setFolder] = useState(had?.folder ?? at?.folder ?? (bots.length === 1 && bots[0].folders.length === 1 ? bots[0].folders[0].path : ''));
  const [endings, setEndings] = useState(had?.endings?.join(', ') ?? '');
  const [prompt, setPrompt] = useState(original?.prompt ?? '');
  const [name, setName] = useState<string | null>(original?.title ?? null);
  const [tried, setTried] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const open = useRef(true);
  useEffect(() => { open.current = true; return () => { open.current = false; }; }, []);
  const folders = bots.find((b) => b.id === botId)?.folders ?? [];
  const kinds = parseEndings(endings);
  const title = (name ?? deriveName(prompt)).trim();
  // A folder let go of meanwhile is not chosen any more.
  const chosen = folders.some((f) => f.path === folder);
  const missing = !botId || !chosen || !prompt.trim() || !title;

  const save = async () => {
    setTried(true);
    const b = bridge();
    if (missing || !kinds || saving || !b?.routineSet) return;
    setSaving(true);
    setError(null);
    try {
      const r = await b.routineSet({
        botId, title, prompt: prompt.trim(),
        schedule: { kind: 'files', folder, ...(kinds.length > 0 ? { endings: kinds } : {}) },
        ...(original ? { routineId: original.id, ...(original.quietHours ? { quietHours: original.quietHours } : {}) } : {}),
      });
      // Another pane was opened meanwhile: it stays, with what is in it.
      if (!open.current) return;
      if (r.ok) onSaved(r.id);
      else setError(r.message);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <section
      className="wmux-schedule-composer"
      aria-label={t('schedules.newFiles.title')}
      data-files-routine-editor
      onKeyDown={(e) => {
        if (e.key !== 'Escape' || e.defaultPrevented) return;
        e.preventDefault();
        if (!saving) onClose();
      }}
    >
      <h2 className="wmux-schedule-pane-title">{t('schedules.newFiles.title')}</h2>
      <Field label={t('schedules.newFiles.bot')} layout="stacked">
        <Select
          value={botId}
          disabled={original !== null}
          onChange={(e) => {
            const next = bots.find((b) => b.id === e.target.value);
            setBotId(e.target.value);
            setFolder(next?.folders.length === 1 ? next.folders[0].path : '');
          }}
          data-files-routine-bot
        >
          {!botId && <option value="">{t('schedules.newFiles.pick')}</option>}
          {bots.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
        </Select>
      </Field>
      <Field label={t('schedules.newFiles.folder')} description={t('schedules.newFiles.folderHint')} layout="stacked">
        <Select value={chosen ? folder : ''} disabled={!botId} onChange={(e) => setFolder(e.target.value)} data-files-routine-folder>
          {!chosen && <option value="">{t('schedules.newFiles.pick')}</option>}
          {folders.map((f) => <option key={f.path} value={f.path}>{f.shown}</option>)}
        </Select>
      </Field>
      <Field label={t('schedules.newFiles.endings')} description={t('schedules.newFiles.endingsHint')} layout="stacked">
        <Input value={endings} spellCheck={false} placeholder="pdf, jpg" aria-invalid={kinds === null} onChange={(e) => setEndings(e.target.value)} data-files-routine-endings />
      </Field>
      {kinds === null && <p className="ui-row-error" role="alert">{t('schedules.newFiles.endingsBad')}</p>}
      <Field label={t('schedules.newFiles.prompt')} layout="stacked">
        <TextArea rows={5} value={prompt} maxLength={ROUTINE_LIMITS.PROMPT_MAX} placeholder={t('schedules.newFiles.promptPlaceholder')} onChange={(e) => setPrompt(e.target.value)} data-files-routine-prompt />
      </Field>
      <Field label={t('schedules.name')} layout="stacked">
        <Input value={name ?? deriveName(prompt)} maxLength={ROUTINE_LIMITS.TITLE_MAX} onChange={(e) => setName(e.target.value)} data-files-routine-name />
      </Field>
      <p className="ui-note" data-files-routine-may>{t('schedules.newFiles.may')}</p>
      {tried && missing && <p className="ui-row-error" role="alert" data-files-routine-missing>{t('schedules.newFiles.needed')}</p>}
      {error && <p className="ui-row-error" role="alert" data-files-routine-error>{t('schedules.routines.error', { error })}</p>}
      <div className="wmux-schedule-actions">
        <Button variant="ghost" onClick={onClose} disabled={saving}>{t('schedules.cancel')}</Button>
        <Button variant="primary" onClick={() => void save()} disabled={saving} data-files-routine-save>
          {t(original ? 'schedules.save' : 'schedules.create')}
        </Button>
      </div>
    </section>
  );
}

const onMac = (): boolean => (globalThis as { electronAPI?: { platform?: string } }).electronAPI?.platform === 'darwin';

/** On the routine's page: what waits, what came while nobody looked, what is
 *  wrong with the folder, and what a run may do. */
export function FilesRoutineNotes({ routine: r, busy, onStart }: { routine: BotRoutine; busy: boolean; onStart: () => void }): React.ReactElement {
  const t = useT();
  const { waiting = 0, missed = 0, trouble } = r.files ?? {};
  const watched = r.state === 'active';
  return (
    <section className="wmux-schedule-history" data-files-routine-notes>
      <h3 className="wmux-schedule-section-title">{t('schedules.newFiles.files')}</h3>
      {watched && trouble && <p className="ui-row-error" data-files-routine-trouble={trouble}>{t(`schedules.newFiles.trouble.${trouble === 'refused' && onMac() ? 'refusedMac' : trouble}`)}</p>}
      {waiting > 0 && <p className="ui-note" data-files-routine-waiting>{t(waiting === 1 ? 'schedules.newFiles.waitingOne' : 'schedules.newFiles.waiting', { count: waiting })}</p>}
      {missed > 0 && (
        <div className="flex flex-wrap items-center gap-2" data-files-routine-missed>
          <p className="ui-note">{t(missed === 1 ? 'schedules.newFiles.missedOne' : 'schedules.newFiles.missed', { count: missed })}</p>
          {watched && <Button variant="secondary" size="sm" disabled={busy} onClick={onStart} data-files-routine-start>{t(missed === 1 ? 'schedules.newFiles.startOne' : 'schedules.newFiles.start')}</Button>}
        </div>
      )}
      <p className="ui-note">{t('schedules.newFiles.may')}</p>
    </section>
  );
}
