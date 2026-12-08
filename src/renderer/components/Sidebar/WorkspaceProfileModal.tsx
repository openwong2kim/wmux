import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Workspace } from '../../../shared/types';
import { isSecretLikeEnvKey, isValidEnvKey } from '../../../shared/workspaceProfile';
import { isWslShellPath } from '../../../shared/wslDistro';
import { sameShellPath } from '../../utils/ptyCreateOptions';
import { forgetShellCatalog, workspaceShellLabel } from '../../utils/paneShell';
import { useStore } from '../../stores';
import { useT } from '../../hooks/useT';
import Button from '../ui/Button';
import Input from '../ui/Input';
import Field from '../ui/Field';
import Checkbox from '../ui/Checkbox';
import Select from '../ui/Select';
import Dialog, { DialogBody, DialogFooter, DialogHeader } from '../ui/Dialog';
import { IconWarning, IconX } from '../icons';

interface WorkspaceProfileModalProps {
  workspace: Workspace;
  onClose: () => void;
}

interface EnvRow {
  id: number;
  key: string;
  value: string;
}

/** A shell choice as the select carries it: '' = the global default. */
function shellKey(shell: string | undefined, wslDistro: string | undefined): string {
  return shell ? JSON.stringify([shell, wslDistro ?? '']) : '';
}

function parseShellKey(key: string): { shell?: string; wslDistro?: string } {
  if (!key) return {};
  const [shell, wslDistro] = JSON.parse(key) as [string, string];
  return wslDistro ? { shell, wslDistro } : { shell };
}

interface ShellOption {
  key: string;
  label: string;
}

/**
 * The choices the profile offers: the global default, every shell the app
 * detects (shell:list) and, for WSL, one entry per distribution
 * (shell:wsl-distros) after the plain WSL entry, which follows the
 * Terminal › WSL distribution setting. A saved choice the lists no longer
 * hold stays selectable, marked not found, so opening and saving the dialog
 * never drops it silently. `savedKey` is the option that shows the saved
 * choice: a detected entry it matches (spelled as detected), else its own.
 */
function buildShellOptions(
  shells: ReadonlyArray<{ name: string; path: string }> | null,
  distros: readonly string[],
  saved: { shell?: string; wslDistro?: string },
  t: (key: 'workspaceProfile.shellDefault' | 'workspaceProfile.shellNotFound', vars?: Record<string, string>) => string,
): { options: ShellOption[]; savedKey: string } {
  const options: ShellOption[] = [{ key: '', label: t('workspaceProfile.shellDefault') }];
  let savedKey: string | null = saved.shell ? null : '';
  for (const s of shells ?? []) {
    const key = shellKey(s.path, undefined);
    options.push({ key, label: s.name });
    if (saved.shell && !saved.wslDistro && sameShellPath(s.path, saved.shell)) savedKey = key;
    if (!isWslShellPath(s.path)) continue;
    for (const d of distros) {
      const distroKey = shellKey(s.path, d);
      options.push({ key: distroKey, label: workspaceShellLabel(s.path, d, s.name) });
      if (saved.shell && saved.wslDistro && sameShellPath(s.path, saved.shell) && d.toLowerCase() === saved.wslDistro.toLowerCase()) savedKey = distroKey;
    }
  }
  if (savedKey === null && saved.shell) {
    const own = shellKey(saved.shell, saved.wslDistro);
    const label = workspaceShellLabel(saved.shell, saved.wslDistro);
    // Not judged, as a create does not judge it: the lists have not arrived,
    // the shell list is empty, or the distro list is empty (unknown, not
    // proof the saved distro is gone) beside a detected WSL.
    const unjudged = shells === null || shells.length === 0
      || (!!saved.wslDistro && distros.length === 0 && shells.some((s) => sameShellPath(s.path, saved.shell!)));
    options.push({ key: own, label: unjudged ? label : t('workspaceProfile.shellNotFound', { shell: label }) });
    savedKey = own;
  }
  return { options, savedKey: savedKey ?? '' };
}

let rowSeq = 0;
const nextRowId = (): number => ++rowSeq;

function rowsFromProfile(workspace: Workspace): EnvRow[] {
  const env = workspace.profile?.env ?? {};
  const rows = Object.entries(env).map(([key, value]) => ({ id: nextRowId(), key, value }));
  // Always leave one blank row to type into.
  rows.push({ id: nextRowId(), key: '', value: '' });
  return rows;
}

/**
 * Editor for a workspace's process profile (env vars + optional startup
 * command) applied to NEW panes. Values are shown because the local user is
 * editing them; they are never logged and never published over the metadata
 * bus (setWorkspaceProfile is a plain state write).
 */
export default function WorkspaceProfileModal({ workspace, onClose }: WorkspaceProfileModalProps) {
  const t = useT();
  const setWorkspaceProfile = useStore((s) => s.setWorkspaceProfile);
  const [rows, setRows] = useState<EnvRow[]>(() => rowsFromProfile(workspace));
  const [command, setCommand] = useState<string>(workspace.profile?.defaultPaneCommand ?? '');
  const [startupCwd, setStartupCwd] = useState<string>(workspace.profile?.startupCwd ?? '');
  const [fenceAgents, setFenceAgents] = useState<boolean>(workspace.profile?.fenceAgents === true);
  const savedShell = useMemo(
    () => ({ shell: workspace.profile?.shell, wslDistro: workspace.profile?.wslDistro }),
    [workspace.profile?.shell, workspace.profile?.wslDistro],
  );
  const savedShellKey = shellKey(savedShell.shell, savedShell.wslDistro);
  const [shellChoice, setShellChoice] = useState<string>(savedShellKey);
  const [detectedShells, setDetectedShells] = useState<ReadonlyArray<{ name: string; path: string }> | null>(null);
  const [wslDistros, setWslDistros] = useState<string[]>([]);
  useEffect(() => {
    let cancelled = false;
    const api = window.electronAPI?.shell;
    // A failed list leaves the shells unknown (null), so a saved choice is
    // shown as it is, never judged missing; a failed distro list leaves the
    // shells it came after in place.
    void (api?.list ? api.list() : Promise.resolve([]))
      .then((shells) => {
        if (cancelled) return;
        setDetectedShells(shells);
        if (!shells.some((s) => isWslShellPath(s.path)) || !api?.wslDistros) return;
        void api.wslDistros()
          .then((d) => { if (!cancelled) setWslDistros(d); })
          .catch(() => { if (!cancelled) setWslDistros([]); });
      })
      .catch(() => { /* shells stay unknown */ });
    return () => { cancelled = true; };
  }, []);
  const { options: shellOptions, savedKey: shownSavedKey } = useMemo(
    () => buildShellOptions(detectedShells, wslDistros, savedShell, t),
    [detectedShells, wslDistros, savedShell, t],
  );
  // Untouched, the select shows the saved choice by the option that stands
  // for it, which may spell its path the way detection does.
  useEffect(() => {
    setShellChoice((current) => (current === savedShellKey ? shownSavedKey : current));
  }, [savedShellKey, shownSavedKey]);
  // The fence needs the OS sandbox (macOS, Linux): never offered on Windows.
  const fenceUnavailable = window.electronAPI?.platform === 'win32';

  const updateRow = useCallback((id: number, patch: Partial<EnvRow>) => {
    setRows((prev) => {
      const next = prev.map((r) => (r.id === id ? { ...r, ...patch } : r));
      // Keep a trailing blank row so there's always somewhere to type.
      const last = next[next.length - 1];
      if (!last || last.key.trim() !== '' || last.value.trim() !== '') {
        next.push({ id: nextRowId(), key: '', value: '' });
      }
      return next;
    });
  }, []);

  const removeRow = useCallback((id: number) => {
    setRows((prev) => {
      const next = prev.filter((r) => r.id !== id);
      if (next.length === 0) next.push({ id: nextRowId(), key: '', value: '' });
      return next;
    });
  }, []);

  const handleSave = useCallback(() => {
    const env: Record<string, string> = {};
    for (const row of rows) {
      const key = row.key.trim();
      if (key === '') continue;
      env[key] = row.value;
    }
    // setWorkspaceProfile normalizes (drops invalid/reserved AND secret-named
    // keys, collapses an empty profile to undefined) — it is the single
    // enforcing boundary, so we just hand it the raw rows.
    setWorkspaceProfile(workspace.id, { env, defaultPaneCommand: command, startupCwd, ...(fenceAgents && !fenceUnavailable ? { fenceAgents: true } : {}), ...parseShellKey(shellChoice) });
    // A shell installed since the last create's read is judged afresh.
    forgetShellCatalog();
    onClose();
  }, [rows, command, startupCwd, fenceAgents, fenceUnavailable, shellChoice, setWorkspaceProfile, workspace.id, onClose]);

  // A key is flagged invalid (red, dropped on save) when non-empty but not a
  // valid, non-reserved name.
  const invalidIds = useMemo(() => {
    const set = new Set<number>();
    for (const row of rows) {
      const key = row.key.trim();
      if (key !== '' && !isValidEnvKey(key)) set.add(row.id);
    }
    return set;
  }, [rows]);

  // A key is flagged secret-looking when it's a valid name that matches the
  // inherited-env denylist (e.g. *_KEY, *_TOKEN). By policy these are NOT
  // persisted in plaintext — normalizeEnv drops them on save — so the editor
  // tells the user the key won't be saved and to point at a config directory
  // instead. (Reserved/invalid keys are already covered by `invalidIds`.)
  const secretIds = useMemo(() => {
    const set = new Set<number>();
    for (const row of rows) {
      const key = row.key.trim();
      if (key !== '' && isValidEnvKey(key) && isSecretLikeEnvKey(key)) set.add(row.id);
    }
    return set;
  }, [rows]);

  // Escape and the backdrop close it without saving (ui/Dialog).
  return (
    <Dialog onClose={onClose} closeOnBackdrop width={480} zIndexClassName="z-[var(--z-modal-top)]">
      <DialogHeader
        title={t('workspaceProfile.title')}
        description={t('workspaceProfile.subtitle', { name: workspace.name })}
      />
      <DialogBody>
        {/* Env rows */}
        <section>
          <p className="ui-group-label">{t('workspaceProfile.envHeading')}</p>
          <div className="flex flex-col gap-2">
            {rows.map((row) => (
              <div key={row.id}>
                <div className="flex items-center gap-2">
                  <Input
                    className="flex-1 min-w-0 text-[12px] font-mono"
                    style={invalidIds.has(row.id) ? { borderColor: 'var(--accent-red)' } : undefined}
                    placeholder={t('workspaceProfile.keyPlaceholder')}
                    value={row.key}
                    spellCheck={false}
                    autoCapitalize="off"
                    autoCorrect="off"
                    onChange={(e) => updateRow(row.id, { key: e.target.value })}
                  />
                  <span className="text-[13px] text-[var(--text-sub)]" aria-hidden="true">=</span>
                  <Input
                    className="flex-1 min-w-0 text-[12px] font-mono"
                    placeholder={t('workspaceProfile.valuePlaceholder')}
                    value={row.value}
                    spellCheck={false}
                    autoCapitalize="off"
                    autoCorrect="off"
                    onChange={(e) => updateRow(row.id, { value: e.target.value })}
                  />
                  <Button
                    variant="icon"
                    className="w-7 h-7 flex-shrink-0"
                    title={t('workspaceProfile.removeRow')}
                    aria-label={t('workspaceProfile.removeRow')}
                    onClick={() => removeRow(row.id)}
                  >
                    <IconX size={12} />
                  </Button>
                </div>
                {invalidIds.has(row.id) && (
                  <p className="ui-row-error">{t('workspaceProfile.invalidKey')}</p>
                )}
                {secretIds.has(row.id) && !invalidIds.has(row.id) && (
                  <p className="m-0 mt-0.5 text-[11px] leading-4" style={{ color: 'var(--accent-yellow)' }}>
                    {t('workspaceProfile.secretKeyWarning')}
                  </p>
                )}
              </div>
            ))}
          </div>
        </section>

        {/* The shell new terminals start in (utils/paneShell.ts). */}
        <Field
          label={t('workspaceProfile.shellHeading')}
          description={t('workspaceProfile.shellHint')}
          layout="stacked"
        >
          <Select
            className="w-full text-[12px]"
            value={shellChoice}
            onChange={(e) => setShellChoice(e.target.value)}
            data-workspace-shell
          >
            {shellOptions.map((o) => (
              <option key={o.key} value={o.key}>{o.label}</option>
            ))}
          </Select>
        </Field>

        <Field label={t('workspaceProfile.commandHeading')} layout="stacked">
          <Input
            className="w-full text-[12px] font-mono"
            placeholder={t('workspaceProfile.commandPlaceholder')}
            value={command}
            spellCheck={false}
            onChange={(e) => setCommand(e.target.value)}
          />
        </Field>

        {/* Startup directory (issue #175) */}
        <Field
          label={t('workspaceProfile.startupCwdHeading')}
          description={t('workspaceProfile.startupCwdHint')}
          layout="stacked"
        >
          <Input
            className="w-full text-[12px] font-mono"
            placeholder={t('workspaceProfile.startupCwdPlaceholder')}
            value={startupCwd}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            onChange={(e) => setStartupCwd(e.target.value)}
          />
        </Field>

        {/* The worker fence for new terminals (main/agents/paneFence.ts). */}
        <Field
          label={t('workspaceProfile.fenceAgents')}
          description={fenceUnavailable ? t('paneFence.unavailable') : t('workspaceProfile.fenceAgentsHint')}
        >
          <Checkbox checked={fenceAgents && !fenceUnavailable} onCheckedChange={setFenceAgents} disabled={fenceUnavailable} data-workspace-fence-agents />
        </Field>

        {/* Warnings */}
        <div className="ui-notice flex items-start gap-2.5 px-3.5 py-3">
          <span className="shrink-0 pt-0.5 text-[var(--text-sub)]" aria-hidden="true">
            <IconWarning size={12} />
          </span>
          <div className="flex flex-col gap-1 text-[11px] leading-4 text-[var(--text-sub)]">
            <p className="m-0 text-[var(--text-main)]">{t('workspaceProfile.warningNewPanes')}</p>
            <p className="m-0">{t('workspaceProfile.warningNotSandbox')}</p>
            <p className="m-0">{t('workspaceProfile.warningPlaintext')}</p>
          </div>
        </div>
      </DialogBody>
      <DialogFooter>
        <Button size="md" variant="secondary" onClick={onClose}>
          {t('workspaceProfile.cancel')}
        </Button>
        <Button size="md" variant="primary" onClick={handleSave}>
          {t('workspaceProfile.save')}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
