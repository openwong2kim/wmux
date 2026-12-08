// ─── A bot as a file: export, "Add from a file…", the first turn-on ────────
//
// (shared/botPackage.ts.) Three views, words only:
//   BotExportRow       Stop or remove's "Export to a file…": a dialog of what
//                      goes and what does not, then main's save dialog.
//   BotImportDialog    after main's open dialog: what comes, what asks first
//                      (each skill on its card), what stays off, what to set
//                      up, what was left out, the scan's warnings. Focus
//                      starts on Cancel. Text is plain, never rendered.
//   BotFirstOnConfirm  the first turn-on of a bot added from a file: what
//                      will wake it, before it does.
import { useRef, useState } from 'react';
import type { ReactElement } from 'react';
import Dialog, { DialogBody, DialogFooter, DialogHeader } from '../ui/Dialog';
import Button from '../ui/Button';
import type { BotEngine, BotTemplate, BotTrigger } from '../../../shared/bot';
import { wakesOnUntrustedAuthors } from '../../../shared/botPackage';
import type { BotExportPreview, BotExportPreviewResult, BotExportResult, BotImportPickResult, BotImportPreview, BotImportRequest, BotImportResult } from '../../../shared/botPackage';
import { botWakesOn } from './botSettings';
import { BOT_IMPORT_APP_NAMES, type BotImportApp, type BotImportAppsListResult, type BotImportAppsPickRequest } from '../../../shared/botImportApps';
import { recipeConnectorName } from '../../../shared/botRecipes';
import { useStore } from '../../stores';

type T = (key: string, vars?: Record<string, string | number>) => string;

export interface BotPackagePort {
  readonly available: boolean;
  exportPreview(botId: string): Promise<BotExportPreviewResult>;
  exportBot(botId: string): Promise<BotExportResult>;
  pickFile(): Promise<BotImportPickResult>;
  importBot(req: BotImportRequest): Promise<BotImportResult>;
  /** Bring over from OpenClaw or Hermes (shared/botImportApps.ts). */
  listApps(): Promise<BotImportAppsListResult>;
  pickApp(req: BotImportAppsPickRequest): Promise<BotImportPickResult>;
}

const UNAVAILABLE = { ok: false as const, code: 'not_started' as const, message: 'Not available in this build.' };

function bridgePort(): BotPackagePort {
  type F = { botExportPreview?: BotPackagePort['exportPreview']; exportBot?: BotPackagePort['exportBot']; pickBotFile?: BotPackagePort['pickFile']; importBot?: BotPackagePort['importBot']; listImportApps?: BotPackagePort['listApps']; pickImportApp?: BotPackagePort['pickApp'] };
  const f = (globalThis as { electronAPI?: { factory?: F } }).electronAPI?.factory;
  return {
    available: !!f?.botExportPreview && !!f.exportBot && !!f.pickBotFile && !!f.importBot,
    exportPreview: (id) => f?.botExportPreview?.(id) ?? Promise.resolve(UNAVAILABLE),
    exportBot: (id) => f?.exportBot?.(id) ?? Promise.resolve(UNAVAILABLE),
    pickFile: () => f?.pickBotFile?.() ?? Promise.resolve(UNAVAILABLE),
    importBot: (req) => f?.importBot?.(req) ?? Promise.resolve(UNAVAILABLE),
    listApps: () => f?.listImportApps?.() ?? Promise.resolve(UNAVAILABLE),
    pickApp: (req) => f?.pickImportApp?.(req) ?? Promise.resolve(UNAVAILABLE),
  };
}

let port: BotPackagePort | null = null;
export function getBotPackagePort(): BotPackagePort {
  port ??= bridgePort();
  return port;
}
/** Tests. */
export function setBotPackagePort(next: BotPackagePort | null): void {
  port = next;
}

export function Group({ title, children, testId }: { title: string; children: React.ReactNode; testId: string }): ReactElement {
  return (
    <div data-testid={testId} className="flex flex-col gap-1">
      <span className="text-[11px] text-[var(--text-muted)]">{title}</span>
      <div className="flex flex-col gap-0.5 text-[13px] text-[var(--text-main)]">{children}</div>
    </div>
  );
}

export const Line = ({ children, muted = false }: { children: React.ReactNode; muted?: boolean }) => (
  <span className={`break-words ${muted ? 'text-[var(--text-sub)]' : ''}`}>{children}</span>
);

// ── Export ──────────────────────────────────────────────────────────────────

export function BotExportRow({ botId, t, port: p = getBotPackagePort() }: { botId: string; t: T; port?: BotPackagePort }): ReactElement | null {
  const [preview, setPreview] = useState<BotExportPreview | null>(null);
  const [note, setNote] = useState<string | null>(null);
  // A failed save, shown in the dialog that is still open.
  const [saveError, setSaveError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (!p.available) return null;
  const open = () => {
    setNote(null);
    setSaveError(null);
    void p.exportPreview(botId).then((r) => (r.ok ? setPreview(r.preview) : setNote(r.message)), () => setNote(t('bots.package.failed')));
  };
  const save = () => {
    setBusy(true);
    void p.exportBot(botId).then((r) => {
      if (r.ok) { setPreview(null); setNote(t('bots.package.exported', { file: r.fileName })); }
      else if (r.code !== 'cancelled') setSaveError(r.message);
    }, () => setSaveError(t('bots.package.failed'))).finally(() => setBusy(false));
  };
  return (
    <div className="flex flex-col gap-1" data-bot-export>
      <div>
        <Button size="sm" variant="secondary" data-testid="bot-export-open" onClick={open}>{t('bots.package.export')}</Button>
      </div>
      <p className="m-0 text-[11px] text-[var(--text-muted)]">{t('bots.package.exportHint')}</p>
      {note && <p role="status" className="m-0 text-[12px] text-[var(--text-sub)]">{note}</p>}
      {preview && (
        <Dialog width={520} onClose={() => setPreview(null)} data-testid="bot-export-dialog">
          <DialogHeader title={t('bots.package.exportTitle', { name: preview.name })} description={t('bots.package.exportSubtitle')} />
          <DialogBody>
            <div className="flex flex-col gap-3 text-left">
              <Group title={t('bots.package.goes')} testId="bot-export-goes">
                <Line>{t('bots.package.nameLine', { name: preview.name })}</Line>
                {preview.job && <Line muted><span className="whitespace-pre-wrap">{preview.job}</span></Line>}
                <Line>{t('bots.package.triggers', { count: preview.triggers })}</Line>
                {preview.avatar && <Line>{t('bots.package.picture')}</Line>}
                <Line>{preview.skills.length > 0 ? t('bots.package.skills', { count: preview.skills.length, names: preview.skills.join(', ') }) : t('bots.package.noSkills')}</Line>
                {preview.connections.length > 0 && <Line>{t('bots.package.connectionsNamed', { names: preview.connections.map((c) => recipeConnectorName(c) ?? c).join(', ') })}</Line>}
              </Group>
              <Group title={t('bots.package.notGoing')} testId="bot-export-not">
                {preview.notIncluded.map((n) => <Line key={n} muted>{n}</Line>)}
                <Line muted>{t('bots.package.noKeys')}</Line>
              </Group>
              {preview.refusal && <p role="alert" className="m-0 text-[12px] text-[var(--accent-red)]">{preview.refusal}</p>}
              {saveError && <p role="alert" data-testid="bot-export-error" className="m-0 text-[12px] text-[var(--accent-red)]">{saveError}</p>}
            </div>
          </DialogBody>
          <DialogFooter>
            <Button size="md" variant="secondary" onClick={() => setPreview(null)}>{t('bots.package.cancel')}</Button>
            <Button size="md" variant="primary" data-testid="bot-export-save" disabled={busy || !!preview.refusal} onClick={save}>{t('bots.package.exportSave')}</Button>
          </DialogFooter>
        </Dialog>
      )}
    </div>
  );
}

// ── Add from a file ─────────────────────────────────────────────────────────

const WARNING_KEYS: Record<string, string> = {
  'pipe-to-shell': 'bots.package.warn.pipe',
  sudo: 'bots.package.warn.sudo',
  'sends-file': 'bots.package.warn.sendsFile',
  'hidden-unicode': 'bots.package.warn.hidden',
  instruction: 'bots.package.warn.instruction',
};

/** "Add from a file…": opens main's picker, then the preview. */
export function BotImportButton({ workspaceId, t, onAdded, port: p = getBotPackagePort() }: { workspaceId: string | null; t: T; onAdded?: (botId: string) => void; port?: BotPackagePort }): ReactElement | null {
  const [picked, setPicked] = useState<{ token: string; preview: BotImportPreview } | null>(null);
  const [note, setNote] = useState<string | null>(null);
  if (!p.available || !workspaceId) return null;
  const pick = () => {
    setNote(null);
    void p.pickFile().then((r) => {
      if (r.ok) setPicked({ token: r.token, preview: r.preview });
      else if (r.code !== 'cancelled') setNote(r.message);
    }, () => setNote(t('bots.package.failed')));
  };
  return (
    <>
      <button type="button" data-testid="bot-import-open" onClick={pick} className="text-[12px] text-[var(--text-sub)] underline-offset-2 hover:underline">{t('bots.package.import')}</button>
      {note && <p role="status" className="m-0 text-[12px] text-[var(--text-sub)]">{note}</p>}
      {picked && (
        <BotImportDialog
          preview={picked.preview}
          t={t}
          onCancel={() => setPicked(null)}
          onAdd={() => p.importBot({ token: picked.token, workspaceId }).then((r) => {
            // A failure stays in the open dialog (BotImportDialog shows it).
            if (!r.ok) throw new Error(r.message);
            setPicked(null);
            // A toast: the Add form closes behind it.
            useStore.getState().pushToast({ message: r.skillsOffered < r.skillsTotal ? t('bots.package.addedSome', { offered: r.skillsOffered, total: r.skillsTotal }) : t('bots.package.added'), level: r.skillsOffered < r.skillsTotal ? 'warn' : 'info' });
            onAdded?.(r.botId);
          })}
        />
      )}
    </>
  );
}

export function BotImportDialog({ preview, t, onCancel, onAdd }: { preview: BotImportPreview; t: T; onCancel: () => void; onAdd: () => Promise<void> }): ReactElement {
  const cancelRef = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(false);
  // A failed Add, shown in the dialog that stays open.
  const [error, setError] = useState<string | null>(null);
  const wakes = botWakesOn(preview.triggers).map((k) => t(k));
  return (
    <Dialog width={560} onClose={onCancel} initialFocusRef={cancelRef} data-testid="bot-import-dialog">
      <DialogHeader
        title={preview.source?.kind === 'app' ? t('bots.importApps.previewTitle', { name: preview.name, app: BOT_IMPORT_APP_NAMES[preview.source.app] }) : t('bots.package.importTitle', { name: preview.name })}
        description={preview.source?.kind === 'app' ? t('bots.importApps.previewSubtitle', { path: preview.source.shownPath }) : t('bots.package.importSubtitle', { file: preview.fileName })}
      />
      <DialogBody>
        <div className="flex max-h-[60vh] flex-col gap-3 overflow-y-auto text-left">
          <Group title={t('bots.package.comes')} testId="bot-import-comes">
            <Line>{t('bots.package.nameLine', { name: preview.name })}</Line>
            {preview.job && <Line muted><span className="whitespace-pre-wrap">{preview.job}</span></Line>}
            {preview.jobShortened && <Line muted>{t('bots.importApps.jobShortened')}</Line>}
            <Line>{t('bots.package.wakesOn', { list: wakes.join(' · ') })}</Line>
            {wakesOnUntrustedAuthors(preview.triggers) && <Line muted>{t('bots.package.firstOnAnyone')}</Line>}
            <Line>{preview.engine.kind === 'hermes-managed' ? t('bots.package.engineHermes') : preview.engine.model ? t('bots.package.engineClaudeModel', { model: preview.engine.model }) : t('bots.package.engineClaude')}</Line>
            <Line>{t('bots.package.template', { template: t(`bots.package.templates.${preview.template}`) })}</Line>
            {preview.avatar && <Line>{t('bots.package.picture')}</Line>}
          </Group>
          <Group title={t('bots.package.asksFirst')} testId="bot-import-asks">
            {preview.skills.length > 0 ? preview.skills.map((s) => <Line key={s.name}>{s.name}<span className="text-[var(--text-sub)]">{` — ${s.description}`}</span></Line>) : <Line muted>{t('bots.package.noSkills')}</Line>}
            {preview.droppedSkills.map((s, i) => <Line key={`d-${i}`} muted>{t('bots.package.skillDropped', { name: s.name, why: s.why })}</Line>)}
          </Group>
          <Group title={t('bots.package.staysOff')} testId="bot-import-off">
            <Line muted>{t('bots.package.offLine')}</Line>
          </Group>
          {preview.connections.length > 0 && (
            <Group title={t('bots.package.setUp')} testId="bot-import-setup">
              {preview.connections.map((c) => <Line key={c} muted>{recipeConnectorName(c) ?? c}</Line>)}
            </Group>
          )}
          {preview.notIncluded.length > 0 && (
            <Group title={t('bots.package.notIncluded')} testId="bot-import-not">
              {preview.notIncluded.map((n, i) => <Line key={i} muted>{n}</Line>)}
            </Group>
          )}
          {preview.warnings.length > 0 && (
            <Group title={t('bots.package.warnings')} testId="bot-import-warnings">
              {preview.warnings.map((w, i) => <Line key={i}>{t(WARNING_KEYS[w.kind] ?? 'bots.package.warn.instruction', { where: w.where, line: w.line })}</Line>)}
            </Group>
          )}
          <p className="m-0 text-[11px] text-[var(--text-muted)]">{t('bots.package.importNote')}</p>
          {error && <p role="alert" data-testid="bot-import-error" className="m-0 text-[12px] text-[var(--accent-red)]">{error}</p>}
        </div>
      </DialogBody>
      <DialogFooter>
        <Button ref={cancelRef} size="md" variant="secondary" data-testid="bot-import-cancel" onClick={onCancel}>{t('bots.package.cancel')}</Button>
        <Button size="md" variant="primary" data-testid="bot-import-add" disabled={busy} onClick={() => { setBusy(true); setError(null); void onAdd().catch((err: unknown) => setError(err instanceof Error && err.message ? err.message : t('bots.package.failed'))).finally(() => setBusy(false)); }}>{t('bots.package.add')}</Button>
      </DialogFooter>
    </Dialog>
  );
}

// ── The first turn-on ───────────────────────────────────────────────────────

export function BotFirstOnConfirm({ name, triggers, engine, template, importedApp, t, onCancel, onTurnOn }: { name: string; triggers: readonly BotTrigger[]; engine: BotEngine; template?: BotTemplate; importedApp?: BotImportApp; t: T; onCancel: () => void; onTurnOn: () => void }): ReactElement {
  const cancelRef = useRef<HTMLButtonElement>(null);
  const anyone = wakesOnUntrustedAuthors(triggers);
  return (
    <Dialog width={460} onClose={onCancel} initialFocusRef={cancelRef} data-testid="bot-first-on-confirm">
      <DialogHeader title={t('bots.package.firstOnTitle', { name })} description={importedApp && BOT_IMPORT_APP_NAMES[importedApp] ? t('bots.importApps.firstOnSubtitle', { app: BOT_IMPORT_APP_NAMES[importedApp], name }) : t('bots.package.firstOnSubtitle')} />
      <DialogBody>
        <div className="flex flex-col gap-1 text-left text-[13px] text-[var(--text-main)]" data-testid="bot-first-on-wakes">
          {botWakesOn(triggers).map((k) => <span key={k}>{t(k)}</span>)}
          {anyone && <span className="text-[var(--text-sub)]">{t('bots.package.firstOnAnyone')}</span>}
          <span className="mt-1 text-[var(--text-sub)]" data-testid="bot-first-on-engine">{engine.kind === 'claude-sdk' ? (engine.model ? t('bots.package.engineClaudeModel', { model: engine.model }) : t('bots.package.engineClaude')) : t('bots.package.engineHermes')}</span>
          <span className="text-[var(--text-sub)]">{t('bots.package.template', { template: t(`bots.package.templates.${template ?? 'custom'}`) })}</span>
        </div>
      </DialogBody>
      <DialogFooter>
        <Button ref={cancelRef} size="md" variant="secondary" data-testid="bot-first-on-cancel" onClick={onCancel}>{t('bots.package.cancel')}</Button>
        <Button size="md" variant="primary" data-testid="bot-first-on-go" onClick={onTurnOn}>{t('botsPage.settings.turnOn')}</Button>
      </DialogFooter>
    </Dialog>
  );
}
