// The resume row on a pane recovered after a restart whose last agent was one
// of the operator's custom agents (customAgentResume.ts). Shown only while that
// agent is still listed, offered in the agent pickers and has a session picker;
// a click opens the picker in a new tab and closes the recovered shell once
// that tab exists. Same row as the registry agents' resume pill (Pane.tsx).

import { useState } from 'react';
import { useStore } from '../../stores';
import { useT } from '../../hooks/useT';
import { useCustomAgentPickers, refreshCustomAgentPickers } from '../../hooks/useCustomAgentPickers';
import { customAgentPickerAvailable } from '../../../shared/customAgents';
import { resumeCustomAgent } from '../../utils/customAgentResume';
import { withPaneShellThen } from '../../utils/paneShell';
import { withWorkspaceProfile, type PtyCreateOptions } from '../../utils/ptyCreateOptions';
import { isWslShellPath } from '../../../shared/wslDistro';
import { getWorkspaceLeafPanes } from '../../../shared/paneUtils';

/** How long a resume waits to see its agent in the new tab before it keeps
 *  the recovered shell beside it instead of closing it. */
const AGENT_SEEN_WAIT_MS = 30_000;
const AGENT_SEEN_POLL_MS = 1_000;

/** Whether `stem` runs in `ptyId` (the daemon's process tracker), until it
 *  does, the pty is gone from the list, or the wait runs out. */
async function waitForCustomAgent(ptyId: string, stem: string): Promise<boolean> {
  const until = Date.now() + AGENT_SEEN_WAIT_MS;
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, AGENT_SEEN_POLL_MS));
    const rows = await window.electronAPI.pty.list().catch(() => null);
    if (!rows) continue;
    const row = rows.find((r) => r.id === ptyId);
    if (!row) return false;
    if (row.customAgentLive === stem) return true;
  }
  return false;
}

/** Whether some tab of the workspace holds `ptyId`. */
function tabHolds(workspaceId: string, ptyId: string): boolean {
  const ws = useStore.getState().workspaces.find((w) => w.id === workspaceId);
  return !!ws && getWorkspaceLeafPanes(ws).some((leaf) => leaf.surfaces.some((s) => s.ptyId === ptyId));
}

interface Props {
  paneId: string;
  workspaceId: string;
  surfaceId: string;
  ptyId: string;
  cwd?: string;
  /** The recovered tab's shell, so the new tab runs in the same one. */
  shell?: string;
}

export function CustomAgentResumePill({ paneId, workspaceId, surfaceId, ptyId, cwd, shell }: Props) {
  const t = useT();
  const hint = useStore((s) => s.resumeCustomHintByPtyId[ptyId]);
  const live = useStore((s) => s.agentAliveByPtyId[ptyId] === true || s.commandRunningByPtyId[ptyId] === true);
  const ready = useStore((s) => s.ptyReadyByPtyId[ptyId] === true);
  const pickers = useCustomAgentPickers(!!hint);
  const [busy, setBusy] = useState(false);
  const entry = hint ? pickers.find((e) => e.stem === hint.stem) : undefined;
  // Removed, hidden from the pickers, or without a session picker: no row.
  if (!hint || live || !entry || entry.picker !== true || !customAgentPickerAvailable(entry)) return null;

  const label = t('resume.customLabel', { agent: entry.name });
  const tooltip = t('resume.customTooltip', { agent: entry.name });

  const onResume = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (busy) return;
    setBusy(true);
    const state = useStore.getState();
    const profile = state.workspaces.find((w) => w.id === workspaceId)?.profile;
    const offer = {
      stem: hint.stem,
      workspaceId,
      ...(cwd ? { cwd } : {}),
      // A WSL pane's new tab starts in the same distro, as the same user
      // (main reads both off the live pane). Any other tab takes the
      // workspace's shell, as a new tab does.
      ...(shell && isWslShellPath(shell) ? { shell, wslFrom: ptyId } : {}),
    };
    const result = await resumeCustomAgent(offer, {
      readAgents: async () => window.electronAPI?.fanout?.getCustomAgents?.(),
      askApproval: async (stem) => window.electronAPI?.fanout?.askCustomAgentApproval?.(stem),
      create: (options: PtyCreateOptions) => withPaneShellThen(options, profile, state.defaultShell, async (shellOptions) => {
        const made = await (window.electronAPI.pty.create(withWorkspaceProfile(shellOptions, profile)) as Promise<{ id: string; cwd?: string }>);
        return { ...made, ...(shellOptions.shell ? { shell: shellOptions.shell } : {}) };
      }),
      addTab: (newPtyId, newShell, newCwd) => {
        useStore.getState().addSurface(paneId, newPtyId, newShell, newCwd, workspaceId);
        return tabHolds(workspaceId, newPtyId);
      },
      disposeNew: (newPtyId) => window.electronAPI.pty.dispose(newPtyId),
      waitForAgent: waitForCustomAgent,
      closeShell: () => {
        window.electronAPI.pty.dispose(ptyId);
        useStore.getState().closeSurface(paneId, surfaceId, workspaceId);
      },
    });
    setBusy(false);
    if (result.ok) {
      useStore.getState().clearResumeHint(ptyId);
      return;
    }
    if (result.reason === 'cancelled') return;
    if (result.reason === 'unavailable') {
      useStore.getState().clearResumeHint(ptyId);
      await refreshCustomAgentPickers().catch(() => undefined);
      return;
    }
    useStore.getState().pushToast({ level: 'error', message: t('customAgentPicker.failed', { error: result.error ?? '' }) });
  };

  return (
    <span
      data-testid="custom-agent-resume-row"
      onClick={(e) => e.stopPropagation()}
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 6,
        flexShrink: 0,
        height: 40,
        minWidth: 0,
        padding: '0 8px',
        overflow: 'hidden',
        backgroundColor: 'var(--bg-mantle)',
        borderBottom: '1px solid var(--border-soft)',
        boxSizing: 'border-box',
        fontSize: 10,
        fontFamily: 'ui-monospace, monospace',
        fontWeight: 600,
        letterSpacing: '0.04em',
      }}
    >
      {/* DESIGN.md: amber never fills an area; a neutral pill with a thin amber edge. */}
      <span
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 6,
          color: 'var(--text-main)',
          backgroundColor: 'var(--bg-surface)',
          border: '1px solid color-mix(in srgb, var(--accent-cursor) 55%, transparent)',
          borderRadius: 6,
          height: 24,
          boxSizing: 'border-box',
          flexShrink: 0,
          overflow: 'hidden',
        }}
      >
        <button
          data-testid="custom-agent-resume"
          onClick={(e) => { void onResume(e); }}
          disabled={!ready || busy}
          title={tooltip}
          aria-label={label}
          style={{
            padding: '1px 6px',
            font: 'inherit',
            color: 'inherit',
            background: 'none',
            border: 'none',
            cursor: ready && !busy ? 'pointer' : 'default',
            opacity: ready && !busy ? 1 : 0.5,
          }}
        >
          {`▶ ${label}`}
        </button>
        <button
          onClick={(e) => {
            e.stopPropagation();
            useStore.getState().clearResumeHint(ptyId);
          }}
          title={t('resume.dismiss')}
          aria-label={t('resume.dismiss')}
          style={{
            padding: '1px 5px 1px 0',
            font: 'inherit',
            color: 'inherit',
            background: 'none',
            border: 'none',
            cursor: 'pointer',
            opacity: 0.8,
          }}
        >
          ×
        </button>
      </span>
      {cwd && (
        <span
          title={t('resume.runsIn', { cwd })}
          style={{
            flex: '0 1 auto',
            minWidth: 0,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            direction: 'rtl',
            textAlign: 'left',
            fontWeight: 400,
            letterSpacing: 0,
            color: 'var(--text-muted)',
          }}
        >
          <bdi>{t('resume.inCwd', { cwd })}</bdi>
        </span>
      )}
    </span>
  );
}
