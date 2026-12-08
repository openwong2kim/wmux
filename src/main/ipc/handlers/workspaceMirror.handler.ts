// WORKSPACE_MIRROR_PUSH handler — the renderer fire-and-forget push that keeps
// the main-process WorkspaceMirror warm (see WorkspaceMirror.ts). Registered
// with `ipcMain.on` (not `handle`) because it is one-way: the renderer never
// awaits a reply, it just streams the latest full snapshot on structural / status
// change.
//
// Trust basis: the renderer is a first-party surface (same process boundary as
// deck/fanout handlers), so the payload is renderer-trusted. We still
// format-check it defensively — a stale preload, a partial test mock, or a
// renderer mid-teardown could send something malformed, and a bad snapshot must
// be DROPPED (leaving the last-good one in place), never stored or thrown.

import { ipcMain } from 'electron';
import { IPC } from '../../../shared/constants';
import { getWorkspaceMirror } from '../../workspace/WorkspaceMirror';
import { reconcileWorkspaceClaims } from '../../workspace/workspaceClaimTrust';
import { getWorkerTempDirSweeper } from '../../worktask/fanoutTempDir';
import { getWorkspaceSettleService } from '../../workspace/settle/workspaceSettleHost';
import type {
  WorkspaceListEntry,
  FleetSnapshot,
  FleetSnapshotPane,
  WorkspaceMirrorPushPayload,
} from '../../../shared/workspaceMirror';
import type { AgentStatus } from '../../../shared/types';

// Ids key maps / route hooks — reject anything that isn't a plausible id token
// (mirrors deck.handler.ts WORKSPACE_ID_RE). Applied to workspace ids and, more
// loosely, to pty ids below.
const WORKSPACE_ID_RE = /^[A-Za-z0-9._-]{1,80}$/;
// PTY ids are daemon session ids — a superset alphabet, but still bounded and
// character-restricted so a malformed id can never become a routing key.
const PTY_ID_RE = /^[A-Za-z0-9._:@/-]{1,120}$/;
// A pane's auto tag as paneNaming.ts paneTag() renders it.
const PANE_TAG_RE = /^#w\d{1,6}-\d{1,6}$/;

// The renderer fleet selector's status union — accept only these so a bad status
// string can't leak into a routing consumer. Kept in sync with AgentStatus.
const VALID_AGENT_STATUS: ReadonlySet<string> = new Set<AgentStatus>([
  'running',
  'complete',
  'error',
  'idle',
  'waiting',
  'awaiting_input',
]);

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Validate + normalize one workspace entry. Returns null to drop a bad entry. */
function parseEntry(raw: unknown): WorkspaceListEntry | null {
  if (!isRecord(raw)) return null;
  const id = raw.id;
  const name = raw.name;
  if (typeof id !== 'string' || !WORKSPACE_ID_RE.test(id)) return null;
  if (typeof name !== 'string') return null;

  const entry: WorkspaceListEntry = { id, name };

  if (isRecord(raw.metadata)) {
    const m = raw.metadata;
    entry.metadata = {
      cwd: typeof m.cwd === 'string' ? m.cwd : null,
      gitBranch: typeof m.gitBranch === 'string' ? m.gitBranch : null,
      agentName: typeof m.agentName === 'string' ? m.agentName : null,
      agentStatus: typeof m.agentStatus === 'string' ? m.agentStatus : null,
      status: typeof m.status === 'string' ? m.status : null,
      progress: typeof m.progress === 'number' ? m.progress : null,
    };
  }

  if (typeof raw.startupCwd === 'string' && raw.startupCwd.length > 0 && raw.startupCwd.length <= 4096) {
    entry.startupCwd = raw.startupCwd;
  }

  if (typeof raw.activePtyId === 'string' && PTY_ID_RE.test(raw.activePtyId)) {
    entry.activePtyId = raw.activePtyId;
  } else {
    entry.activePtyId = null;
  }

  if (Array.isArray(raw.ptyIds)) {
    entry.ptyIds = raw.ptyIds.filter(
      (p): p is string => typeof p === 'string' && PTY_ID_RE.test(p),
    );
  }

  return entry;
}

/** Validate + normalize one fleet-snapshot pane. Returns null to drop it. */
function parsePane(raw: unknown): FleetSnapshotPane | null {
  if (!isRecord(raw)) return null;
  // An unspawned surface reports ptyId '' — allowed (empty string is a valid,
  // if unroutable, pane), so only reject a non-string.
  const ptyId = raw.ptyId;
  if (typeof ptyId !== 'string') return null;
  if (ptyId !== '' && !PTY_ID_RE.test(ptyId)) return null;
  const agentStatus = raw.agentStatus;
  if (typeof agentStatus !== 'string' || !VALID_AGENT_STATUS.has(agentStatus)) return null;

  const pane: FleetSnapshotPane = {
    ptyId,
    agentName: typeof raw.agentName === 'string' ? raw.agentName : null,
    agentStatus: agentStatus as AgentStatus,
    isActivePane: raw.isActivePane === true,
  };
  if (typeof raw.cwd === 'string') pane.cwd = raw.cwd;
  // Only a real boolean travels: an absent/garbled field must stay `undefined`
  // ("unknown"), never be coerced to `false` — that is the value the gates read
  // as "this is a shell, do not hold the turn for it".
  if (typeof raw.isAgent === 'boolean') pane.isAgent = raw.isAgent;
  return pane;
}

/** Validate one per-workspace fleet snapshot. Returns null to drop it. */
function parseFleet(raw: unknown): FleetSnapshot | null {
  if (!isRecord(raw)) return null;
  const workspaceId = raw.workspaceId;
  if (typeof workspaceId !== 'string' || !WORKSPACE_ID_RE.test(workspaceId)) return null;
  const ts = typeof raw.ts === 'number' ? raw.ts : 0;
  const panesRaw = Array.isArray(raw.panes) ? raw.panes : [];
  const panes = panesRaw
    .map(parsePane)
    .filter((p): p is FleetSnapshotPane => p !== null);
  return { workspaceId, ts, panes };
}

/**
 * Parse the full push payload. Returns null when it is unusable (not an object /
 * missing entries array) so the caller drops it and keeps the last-good
 * snapshot. Individual malformed entries/panes are filtered, not fatal.
 */
export function parseWorkspaceMirrorPayload(raw: unknown): WorkspaceMirrorPushPayload | null {
  if (!isRecord(raw)) return null;
  if (!Array.isArray(raw.entries) || !Array.isArray(raw.fleets)) return null;
  const entries = raw.entries
    .map(parseEntry)
    .filter((e): e is WorkspaceListEntry => e !== null);
  const fleets = raw.fleets
    .map(parseFleet)
    .filter((f): f is FleetSnapshot => f !== null);
  const ts = typeof raw.ts === 'number' ? raw.ts : 0;
  const out: WorkspaceMirrorPushPayload = { ts, entries, fleets };
  // D2 role bindings (perf root-fix P1): forward the map so the mirror-first
  // binding resolver actually receives it — dropping the field here silently
  // disables the fast path (every push would look like an old renderer and
  // force the round-trip forever). Values stay opaque: ptyOwnership.ts
  // re-normalizes them at the read boundary, so the parser only guards the
  // container shape. Field ABSENT (old renderer) stays absent — the resolver
  // must keep treating that as "unknown", never as "no bindings".
  if (isRecord(raw.roleBindings)) {
    const bindings: Record<string, unknown> = {};
    for (const [ptyId, value] of Object.entries(raw.roleBindings)) {
      if (typeof ptyId === 'string' && ptyId.length > 0) bindings[ptyId] = value;
    }
    out.roleBindings = bindings;
  }
  // ptyId → paneId (per-pane Chrome profiles). Same rule as roleBindings: an
  // absent field stays absent ("unknown, round-trip"), and only plausible ids
  // on both sides travel, because the pair becomes a routing decision.
  if (isRecord(raw.panePtys)) {
    const panePtys: Record<string, string> = {};
    for (const [ptyId, paneId] of Object.entries(raw.panePtys)) {
      if (PTY_ID_RE.test(ptyId) && typeof paneId === 'string' && PTY_ID_RE.test(paneId)) {
        panePtys[ptyId] = paneId;
      }
    }
    out.panePtys = panePtys;
  }
  // Every pane id (pane-binding prune). Absent stays absent: unknown, never "no panes".
  if (Array.isArray(raw.paneIds)) {
    out.paneIds = raw.paneIds.filter((id): id is string => typeof id === 'string' && PTY_ID_RE.test(id));
  }
  // paneId → auto tag (computer-use marker labels). Only well-formed `#w<n>-<n>`
  // tags travel: the tag reaches an on-screen label. Absent stays absent (unknown).
  if (isRecord(raw.paneTags)) {
    const paneTags: Record<string, string> = {};
    for (const [paneId, tag] of Object.entries(raw.paneTags)) {
      if (PTY_ID_RE.test(paneId) && typeof tag === 'string' && PANE_TAG_RE.test(tag)) paneTags[paneId] = tag;
    }
    out.paneTags = paneTags;
  }
  // Only a literal true counts: anything else keeps the startup Deck reconcile off.
  if (raw.sessionRestored === true) out.sessionRestored = true;
  if (raw.sessionLoadSettled === true) out.sessionLoadSettled = true;
  // Sidebar pins (settle exemption). Absent (old renderer) stays absent.
  if (Array.isArray(raw.pinnedIds)) {
    out.pinnedIds = raw.pinnedIds.filter((id): id is string => typeof id === 'string' && WORKSPACE_ID_RE.test(id));
  }
  // The viewed workspace/pane (HQ brain context line). A bad workspace id drops
  // the field (unknown); a bad pane id keeps the workspace with no pane.
  if (isRecord(raw.viewed) && typeof raw.viewed.workspaceId === 'string'
    && WORKSPACE_ID_RE.test(raw.viewed.workspaceId)) {
    const { paneId, cwd, branch } = raw.viewed;
    out.viewed = {
      workspaceId: raw.viewed.workspaceId,
      paneId: typeof paneId === 'string' && PTY_ID_RE.test(paneId) ? paneId : null,
      // Bounded here; the context line re-checks and sanitizes both.
      ...(typeof cwd === 'string' && cwd.length > 0 && cwd.length <= 4096 ? { cwd } : {}),
      ...(typeof branch === 'string' && branch.length > 0 && branch.length <= 512 ? { branch } : {}),
    };
  }
  // The Bots worker panel's workspace. A bad id drops the field (none).
  if (typeof raw.panelWorkspaceId === 'string' && WORKSPACE_ID_RE.test(raw.panelWorkspaceId)) out.panelWorkspaceId = raw.panelWorkspaceId;
  return out;
}

/**
 * Register the fire-and-forget WORKSPACE_MIRROR_PUSH listener. Idempotent
 * (removeAllListeners first) so an HMR reload / re-registration never
 * double-stores. Returns a disposer for symmetric teardown.
 */
export function registerWorkspaceMirrorHandler(): () => void {
  const onPush = (_event: Electron.IpcMainEvent, raw: unknown): void => {
    const payload = parseWorkspaceMirrorPayload(raw);
    // Drop a structurally-unusable push — never overwrite last-good with junk.
    if (!payload) return;
    getWorkspaceMirror().setSnapshot(payload);
    // #922 — retire workspace claim tokens whose workspace is gone. This push
    // is the only authoritative workspace-lifecycle signal main receives: the
    // sidebar's X, the close keybinding and the settings reset all remove a
    // workspace through the renderer store without touching a main handler, so
    // the `workspace.close` RPC alone would leave those claims bound forever.
    // Best-effort and last — a bookkeeping failure must never cost the mirror
    // the snapshot it just accepted.
    try {
      reconcileWorkspaceClaims(payload.entries.map((e) => e.id));
    } catch {
      /* claim bookkeeping must never affect the mirror */
    }
    // Fan-out worker temp dirs whose task workspace is gone. In-memory and
    // cheap; any removal runs on the sweeper's async queue.
    try {
      getWorkerTempDirSweeper().reconcile(payload.entries.map((e) => e.id));
    } catch {
      /* temp-dir bookkeeping must never affect the mirror */
    }
    // Settle rules read agent status and pins from this same push.
    try {
      getWorkspaceSettleService()?.noteMirror(payload);
    } catch (err) {
      console.error('[workspaceSettle] mirror note failed:', err);
    }
  };
  ipcMain.removeAllListeners(IPC.WORKSPACE_MIRROR_PUSH);
  ipcMain.on(IPC.WORKSPACE_MIRROR_PUSH, onPush);

  return () => {
    ipcMain.removeAllListeners(IPC.WORKSPACE_MIRROR_PUSH);
  };
}
