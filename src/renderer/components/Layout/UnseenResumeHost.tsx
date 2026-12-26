// Resumes the agents of panes nobody sees after a restart (a workspace outside
// the multiview grid, a stashed pane), as a mounted hidden pane does itself:
// it mounts the terminal of such a pane out of sight, which starts or attaches
// the session, and lets it go some time after the resume line is typed. The
// session keeps running in the daemon, as a parked workspace's does.
//
// Not a way around #2398 (a shell for every pane nobody opened ran the machine
// out of memory): only a pane with an exact conversation to go on with is
// mounted, and only a few start at a time.

import { useEffect, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useStore } from '../../stores';
import type { StoreState } from '../../stores';
import type { ResumeBinding } from '../../../shared/agentResume';
import { resumeOnStartFor } from '../../stores/selectors/resumeOnStart';
import { resumesOnStart } from '../../stores/selectors/surfaceShown';
import { unseenPanes, type UnseenPane } from '../../stores/selectors/unseenResume';
import { hydrateWithRetry } from './resumeHydrateRetry';
import { ErrorBoundary } from '../ErrorBoundary';
import { mayAutoResume, planAutoResume, useAutoResume } from '../Pane/Pane';
import TerminalComponent from '../Terminal/Terminal';

/** How many start at once; the next one waits for a place. */
export const UNSEEN_RESUME_LIMIT = 3;
/** A pane that has not resumed by then (a folder-trust prompt, a session that
 *  does not start) gives its place up. Shown later it resumes in its own pane, as always. */
export const UNSEEN_RESUME_TIMEOUT_MS = 60_000;
/** How long the terminal stays after the line is typed, no longer in a place:
 *  it is the only one that answers the queries an agent starts with. */
export const UNSEEN_RESUME_SETTLE_MS = 60_000;

type Stored = Readonly<Record<string, { resumeAgent?: string; resumeBinding?: ResumeBinding }>>;
const NONE: Stored = {};

/**
 * Whether the pane has an exact conversation to go on with. The rules are the
 * automatic resume's own (`planAutoResume`, `resumesOnStart`), so a plain
 * shell, a conversation wmux cannot name or a folder that is gone never starts
 * a session or takes a place. `stored`: the sessions the daemon keeps
 * suspended, by pty id. They have no offer yet; it comes with their start.
 */
function hasUnseenResume(
  state: Pick<StoreState, 'resumeHintByPtyId' | 'resumeBindingByPtyId' | 'agentAliveByPtyId' | 'commandRunningByPtyId' | 'resumeAgentOnScreenByPtyId' | 'supervisionByPtyId'>,
  { workspace, surface }: UnseenPane,
  stored: Stored,
): boolean {
  const ptyId = surface.ptyId;
  const agent = ptyId ? state.resumeHintByPtyId[ptyId] : undefined;
  if (!ptyId || !agent) {
    const waiting = ptyId ? stored[ptyId] : surface.pendingRecovery;
    return waiting?.resumeBinding?.cwdMissing !== true && resumesOnStart(waiting, true);
  }
  if (state.supervisionByPtyId[ptyId]) return false;
  return planAutoResume({
    enabled: true,
    agent,
    binding: state.resumeBindingByPtyId[ptyId],
    paneCwds: [surface.cwd, workspace.metadata?.cwd],
    roleBinding: undefined,
    commandRunning: state.commandRunningByPtyId[ptyId],
    agentAlive: state.agentAliveByPtyId[ptyId],
    agentSighted: state.resumeAgentOnScreenByPtyId[ptyId] !== undefined,
  }) !== null;
}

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
    resumeAgentOnScreenByPtyId: s.resumeAgentOnScreenByPtyId,
    supervisionByPtyId: s.supervisionByPtyId,
  })));
  // Which daemon connection stands; 0 without one. A session of the local mode
  // would lose its output with its terminal, so nothing is mounted for it (as
  // useColdParkSweep parks nothing then).
  const [connection, setConnection] = useState(0);
  const connections = useRef(0);
  const [stored, setStored] = useState(NONE);
  /** Surfaces waiting for a place or starting in one, oldest first. */
  const [queue, setQueue] = useState<readonly string[]>([]);
  /** Surfaces whose line is typed and whose terminal stays for the start. */
  const [settling, setSettling] = useState<readonly string[]>([]);
  // Surfaces already answered. The first answer stands for this run: a choice
  // made later is for the next restart (mayAutoResume).
  const answered = useRef(new Set<string>());
  const ready = state.paneGate === 'ready' && connection > 0;

  useEffect(() => {
    let current = true;
    const connect = () => setConnection(++connections.current);
    void window.electronAPI.daemon.whenReady().then(({ connected }) => {
      if (current && connected && connections.current === 0) connect();
    }, () => undefined);
    const offConnected = window.electronAPI.daemon.onConnected((info) => {
      if (info?.replaced === true) {
        // Another daemon recovered every pane: their offers are new.
        answered.current.clear();
        setQueue([]);
        setSettling([]);
        setStored(NONE);
      }
      connect();
    });
    const offDisconnected = window.electronAPI.daemon.onDisconnected(() => setConnection(0));
    return () => { current = false; offConnected(); offDisconnected(); };
  }, []);

  // A session the daemon left stored has no offer in the store. Asked once per
  // connection, and only while an unseen pane of an opted-in workspace could
  // hold one: the daemon reads its file for the answer.
  useEffect(() => {
    if (!ready) return;
    const now = useStore.getState();
    const wanted = unseenPanes(now).some(({ surface }) => surface.ptyId
      && !now.resumeHintByPtyId[surface.ptyId] && resumeOnStartFor(now, { surfaceId: surface.id }).enabled);
    if (!wanted) return;
    return hydrateWithRetry((current) => window.electronAPI.pty.list({ includeSuspended: true }).then((sessions) => {
      if (!current()) return;
      setStored(Object.fromEntries(sessions
        .filter((s) => s.state === 'suspended' && !s.holdReason && s.resumeBinding)
        .map((s) => [s.id, { resumeAgent: s.resumeAgent, resumeBinding: s.resumeBinding }])));
    }), () => true);
  }, [ready, connection]);

  const unseen = unseenPanes(state);
  const byId = new Map(unseen.map((p) => [p.surface.id, p]));
  useEffect(() => {
    // One shown (or closed) meanwhile is its own pane's again, for good.
    const keep = (ids: readonly string[]) => (ids.every((id) => byId.has(id)) ? ids : ids.filter((id) => byId.has(id)));
    const added: string[] = [];
    if (ready) {
      for (const pane of unseen) {
        const { id, ptyId } = pane.surface;
        const offered = !!ptyId && !!state.resumeHintByPtyId[ptyId];
        if (answered.current.has(id) || !(offered || hasUnseenResume(state, pane, stored))) continue;
        const { enabled } = resumeOnStartFor(useStore.getState(), { surfaceId: id });
        if (!enabled || (offered && !mayAutoResume(ptyId, true))) {
          answered.current.add(id);
          if (offered) mayAutoResume(ptyId, false);
        } else if (hasUnseenResume(state, pane, stored)) {
          answered.current.add(id);
          added.push(id);
        }
      }
    }
    setQueue((q) => (added.length > 0 ? [...keep(q), ...added.filter((id) => !q.includes(id))] : keep(q)));
    setSettling(keep);
  });

  const typed = (id: string) => {
    setQueue((q) => q.filter((other) => other !== id));
    setSettling((ids) => (ids.includes(id) ? ids : [...ids, id]));
  };
  const drop = (id: string) => {
    setQueue((q) => q.filter((other) => other !== id));
    setSettling((ids) => ids.filter((other) => other !== id));
  };
  const starting = queue.filter((id) => byId.has(id)).slice(0, UNSEEN_RESUME_LIMIT);
  const mounted = [...settling.filter((id) => !starting.includes(id)), ...starting].flatMap((id) => byId.get(id) ?? []);
  return (
    <div style={{ display: 'none' }} aria-hidden="true" data-unseen-resume>
      {mounted.map((pane) => (
        <UnseenSlot
          key={pane.surface.id}
          unseen={pane}
          settling={settling.includes(pane.surface.id)}
          onTyped={() => typed(pane.surface.id)}
          onDrop={() => drop(pane.surface.id)}
        />
      ))}
    </div>
  );
}

/** One place: the timers live outside the boundary, so a terminal that throws
 *  gives its place up like any other that does not resume. */
function UnseenSlot({ unseen, settling, onTyped, onDrop }: {
  unseen: UnseenPane; settling: boolean; onTyped: () => void; onDrop: () => void;
}) {
  const ptyId = unseen.surface.ptyId;
  const calls = useRef({ onTyped, onDrop });
  calls.current = { onTyped, onDrop };
  // Typing the line takes the offer away. A session replaced meanwhile loses
  // its offer too, but with its pty: the new one brings the offer back.
  const offered = useStore((s) => !!ptyId && !!s.resumeHintByPtyId[ptyId]);
  const offeredPty = useRef<string | null>(null);
  useEffect(() => {
    if (offered) offeredPty.current = ptyId;
    else if (ptyId && offeredPty.current === ptyId) calls.current.onTyped();
  }, [offered, ptyId]);
  useEffect(() => {
    const timer = setTimeout(() => calls.current.onDrop(), settling ? UNSEEN_RESUME_SETTLE_MS : UNSEEN_RESUME_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [settling]);
  return <ErrorBoundary><UnseenResume {...unseen} /></ErrorBoundary>;
}

function UnseenResume({ workspace, pane, surface }: UnseenPane) {
  useAutoResume(pane, workspace, surface);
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
