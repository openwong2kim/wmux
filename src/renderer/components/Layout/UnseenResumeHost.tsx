// Resumes the agents of panes nobody sees after a restart (a workspace outside
// the multiview grid, a stashed pane), as a mounted hidden pane does itself:
// it mounts the terminal of such a pane out of sight, which starts or attaches
// the session, and lets it go once the resume line is typed. The session keeps
// running in the daemon, as a parked workspace's does.
//
// Not a way around #2398 (a shell for every pane nobody opened ran the machine
// out of memory): only a pane with an exact conversation to go on with is
// mounted, and only a few at a time.

import { useEffect, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useStore } from '../../stores';
import type { StoreState } from '../../stores';
import { resumeOnStartFor } from '../../stores/selectors/resumeOnStart';
import { hasUnseenResume, unseenPanes, type UnseenPane } from '../../stores/selectors/unseenResume';
import type { ResumeHint } from '../../stores/selectors/surfaceShown';
import { ErrorBoundary } from '../ErrorBoundary';
import { mayAutoResume, useAutoResume } from '../Pane/Pane';
import TerminalComponent from '../Terminal/Terminal';

/** How many are mounted at once; the next one waits for a place. */
export const UNSEEN_RESUME_LIMIT = 3;
/** A pane that has not resumed by then (a folder-trust prompt, a session that
 *  does not start) gives its place up. Showing it offers the pill, as always. */
export const UNSEEN_RESUME_TIMEOUT_MS = 60_000;

const NONE: Readonly<Record<string, ResumeHint>> = {};

export function UnseenResumeHost() {
  const state = useStore(useShallow((s: StoreState) => ({
    paneGate: s.paneGate,
    workspaces: s.workspaces,
    activeWorkspaceId: s.activeWorkspaceId,
    multiviewIds: s.multiviewIds,
    parkedWorkspaceIds: s.parkedWorkspaceIds,
    appRoute: s.appRoute,
    botsWorkerPanel: s.botsWorkerPanel,
    resumeHintByPtyId: s.resumeHintByPtyId,
    resumeBindingByPtyId: s.resumeBindingByPtyId,
    agentAliveByPtyId: s.agentAliveByPtyId,
    commandRunningByPtyId: s.commandRunningByPtyId,
  })));
  const [connection, setConnection] = useState(0);
  const [suspended, setSuspended] = useState(NONE);
  const [queue, setQueue] = useState<readonly string[]>([]);
  // Surfaces already answered. The first answer stands for this run: a choice
  // made later is for the next restart (mayAutoResume).
  const answered = useRef(new Set<string>());
  const ready = state.paneGate === 'ready';

  useEffect(() => window.electronAPI.daemon.onConnected((info) => {
    // Another daemon recovered every pane: their offers are new.
    if (info?.replaced === true) answered.current.clear();
    setConnection((n) => n + 1);
  }), []);

  // A session the daemon left stored has no offer in the store. Asked once per
  // connection, and only while an unseen pane of an opted-in workspace could
  // hold one: the daemon reads its file for the answer.
  useEffect(() => {
    if (!ready) return;
    const now = useStore.getState();
    const wanted = unseenPanes(now).some(({ surface }) => surface.ptyId
      && !now.resumeHintByPtyId[surface.ptyId] && resumeOnStartFor(now, { surfaceId: surface.id }).enabled);
    if (!wanted) return;
    let current = true;
    void window.electronAPI.pty.list({ includeSuspended: true }).then((sessions) => {
      if (!current) return;
      setSuspended(Object.fromEntries(sessions
        .filter((s) => s.state === 'suspended' && !s.holdReason && s.resumeBinding)
        .map((s) => [s.id, { resumeAgent: s.resumeAgent, resumeBinding: s.resumeBinding }])));
    }, () => undefined);
    return () => { current = false; };
  }, [ready, connection]);

  const candidates = ready ? unseenPanes(state) : [];
  useEffect(() => {
    if (!ready) return;
    const added: string[] = [];
    for (const { surface } of candidates) {
      if (answered.current.has(surface.id) || !hasUnseenResume(state, surface, suspended)) continue;
      answered.current.add(surface.id);
      const { enabled } = resumeOnStartFor(useStore.getState(), { surfaceId: surface.id });
      if (surface.ptyId ? mayAutoResume(surface.ptyId, enabled) : enabled) added.push(surface.id);
    }
    if (added.length > 0) setQueue((q) => [...q, ...added]);
  });

  // One shown (or closed) meanwhile is its own pane's again.
  const byId = new Map(candidates.map((c) => [c.surface.id, c]));
  const running = queue.flatMap((id) => byId.get(id) ?? []).slice(0, UNSEEN_RESUME_LIMIT);
  return (
    <div style={{ display: 'none' }} aria-hidden="true" data-unseen-resume>
      {running.map((c) => (
        <ErrorBoundary key={c.surface.id}>
          <UnseenResume {...c} onDone={() => setQueue((q) => q.filter((id) => id !== c.surface.id))} />
        </ErrorBoundary>
      ))}
    </div>
  );
}

function UnseenResume({ workspace, pane, surface, onDone }: UnseenPane & { onDone: () => void }) {
  useAutoResume(pane, workspace, surface);
  const done = useRef(onDone);
  done.current = onDone;
  // Typing the line takes the offer away. A stored or replaced session gets
  // its offer only after its start, so only one that was there can go.
  const offered = useStore((s) => !!surface.ptyId && !!s.resumeHintByPtyId[surface.ptyId]);
  const wasOffered = useRef(false);
  useEffect(() => {
    if (offered) wasOffered.current = true;
    else if (wasOffered.current) done.current();
  }, [offered]);
  useEffect(() => {
    const timer = setTimeout(() => done.current(), UNSEEN_RESUME_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, []);
  return (
    <TerminalComponent
      ptyId={surface.ptyId || undefined}
      cwd={surface.cwd || undefined}
      isActive={false}
      isWorkspaceVisible={false}
      onPtyCreated={(ptyId) => {
        useStore.getState().updateSurfacePtyId(pane.id, surface.id, ptyId);
        useStore.getState().completeDeadPaneRecovery(surface.id, ptyId);
      }}
      scrollbackFile={surface.scrollbackFile}
      workspaceId={workspace.id}
      surfaceId={surface.id}
      pendingRecovery={surface.pendingRecovery}
    />
  );
}
