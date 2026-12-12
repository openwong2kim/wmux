// Settings → Roles & fan-out → A2A execution: the task supervisor (#3068),
// one workspace whose agents may list and cancel other workspaces' tasks, or
// None (the default). Only a person sets it, here; main holds it and answers
// once the daemon has it (a2a/taskSupervisorGrant.ts). Not offered on
// Windows yet: the daemon cannot verify the calling pane there.
import { useEffect, useMemo, useRef, useState } from 'react';
import { useT } from '../../hooks/useT';
import { useStore } from '../../stores';
import { listedWorkspaces } from '../../../shared/pcRail';
import type { TaskSupervisorGrant } from '../../../shared/a2aTaskSupervisor';
import Select from '../ui/Select';
import { SettingNote, SettingRow } from './SettingsLayout';

const NONE = '';

// A change still waiting on main, shared across mounts: a row mounted while
// it runs reads main's value only once it has answered.
let pendingChange: Promise<unknown> | null = null;

export function TaskSupervisorSetting() {
  const t = useT();
  const api = window.electronAPI?.fanout;
  const onWindows = window.electronAPI?.platform === 'win32';
  const storeWorkspaces = useStore((s) => s.workspaces);
  const workspaces = useMemo(() => listedWorkspaces(storeWorkspaces), [storeWorkspaces]);
  const [granted, setGranted] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notStored, setNotStored] = useState(false);
  // Bumped by each change: the first read, if it answers later, is stale.
  const changes = useRef(0);

  const reload = async (): Promise<void> => {
    try {
      const grant: TaskSupervisorGrant = await api.getTaskSupervisor();
      setGranted(grant?.workspaceId ?? null);
    } catch {
      // A refused set may have ended the grant, so an unread one shows as None.
      setGranted(null);
    }
  };

  useEffect(() => {
    let live = true;
    const at = changes.current;
    void (pendingChange ?? Promise.resolve())
      .then(() => api?.getTaskSupervisor?.())
      .then((g) => { if (live && at === changes.current) setGranted(g?.workspaceId ?? null); }, () => undefined);
    return () => { live = false; };
  }, [api]);

  // A grant naming a workspace that is no longer open reads as None.
  const shown = granted && workspaces.some((w) => w.id === granted) ? granted : NONE;

  const change = async (value: string) => {
    const next = value === NONE ? null : value;
    changes.current += 1;
    setSaving(true);
    setError(null);
    setNotStored(false);
    setGranted(next);
    const request = api.setTaskSupervisor(next);
    const settled = request.catch(() => undefined);
    pendingChange = settled;
    void settled.then(() => { if (pendingChange === settled) pendingChange = null; });
    try {
      const res = await request;
      if (res.ok) {
        setGranted(res.grant?.workspaceId ?? null);
        setNotStored(!res.persisted);
      } else {
        setError(res.error);
        // A refused or unacknowledged set may have ended the previous grant too: show what main holds.
        await reload();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      await reload();
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <SettingRow id="a2atasksupervisor" label={t('settings.a2aTaskSupervisor')} description={t('settings.a2aTaskSupervisorDesc')}>
        <Select
          aria-label={t('settings.a2aTaskSupervisor')}
          className="settings-select"
          data-testid="a2a-task-supervisor"
          value={onWindows ? NONE : shown}
          disabled={onWindows || saving}
          onChange={(e) => { void change(e.target.value); }}
        >
          <option value={NONE}>{t('settings.a2aTaskSupervisorNone')}</option>
          {!onWindows && workspaces.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
        </Select>
      </SettingRow>
      {onWindows && (
        <SettingNote data-testid="a2a-task-supervisor-windows">{t('settings.a2aTaskSupervisorWindows')}</SettingNote>
      )}
      {error && (
        <SettingNote tone="danger" role="alert" data-testid="a2a-task-supervisor-error">
          {t('settings.a2aTaskSupervisorFailed', { error })}
        </SettingNote>
      )}
      {notStored && !error && (
        <SettingNote role="status" data-testid="a2a-task-supervisor-not-stored">{t('settings.a2aTaskSupervisorNotStored')}</SettingNote>
      )}
    </>
  );
}
