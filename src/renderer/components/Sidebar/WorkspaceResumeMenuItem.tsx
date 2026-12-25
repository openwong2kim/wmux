import { useStore } from '../../stores';
import { resumeOnStartFor } from '../../stores/selectors/resumeOnStart';
import { useT } from '../../hooks/useT';
import { t as i18nT } from '../../i18n';
import { IconCheck } from '../icons';

/** Say once that the agents wait for wmux when it does not start at login. */
async function hintStartAtLogin(): Promise<void> {
  // Other platforms have no such setting and answer "off".
  const platform = window.electronAPI?.platform;
  if (platform !== 'darwin' && platform !== 'win32') return;
  const login = await window.electronAPI.autostart?.get().catch(() => undefined);
  if (!login || login.enabled) return;
  useStore.getState().pushToast({
    level: 'info',
    message: i18nT('workspace.resumeAgentsNoLogin'),
    action: {
      label: i18nT('settings.sc.openSettings'),
      onClick: () => useStore.getState().openSettingsTab('general'),
    },
  });
}

/** The row menu's "Resume agents after a restart". Mounted with the open menu only. */
export function WorkspaceResumeMenuItem({ workspaceId, onDone }: { workspaceId: string; onDone: () => void }) {
  const t = useT();
  const on = useStore((s) => resumeOnStartFor(s, { workspaceId }).enabled);
  // Checked through the app setting only: the same check, but no bypass mode.
  const inherited = useStore((s) => on && !resumeOnStartFor(s, { workspaceId }).keepBypass);
  return (
    <button
      role="menuitemcheckbox"
      aria-checked={on}
      className="w-full flex items-center gap-2 text-left px-3 py-1.5 text-xs transition-colors hover:bg-[var(--bg-overlay)]"
      style={{ color: 'var(--text-main)' }}
      title={t(inherited ? 'workspace.resumeAgentsInheritedHint' : 'workspace.resumeAgentsHint')}
      onClick={() => {
        onDone();
        useStore.getState().setWorkspaceResumeAgents(workspaceId, !on);
        if (!on) void hintStartAtLogin();
      }}
      data-workspace-action="resume-agents"
    >
      <span>{t('workspace.resumeAgents')}</span>
      {on && <span className="ml-auto" aria-hidden="true"><IconCheck size={11} /></span>}
    </button>
  );
}
