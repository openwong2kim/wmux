// Which pane takes a file dragged in from Finder or Explorer, and handing it
// over. The pane under the pointer takes it, by what it shows there; a drop
// beside every pane goes to the focused one.
import type { PaneLeaf, Surface, Workspace } from '../../../shared/types';
import { findLeaf } from '../../../shared/paneUtils';
import { t as translate } from '../../i18n';
import { terminalRegistry } from '../../hooks/useTerminal';
import { useStore } from '../../stores';
import { pastePtyChunked } from '../../utils/clipboardChunk';
import { deliverChatDrop, focusChatComposer } from '../Chat/chatAttachments';
import { isChatV2Covering } from '../ChatV2/coverage';
import { deliverMirrorDrop, showRemoteSendNotice, type RegisterDrop } from '../Remote/mirrorFileSend';
import { isTerminalKindSurfaceType, isTerminalSurfaceType, isWorkSurfaceType, splitShownTerminal } from '../Pane/surfaceKinds';

/** The floating terminal's name in `paneDropTarget`: it is no pane of a workspace. */
export const FLOATING_DROP_ID = 'floating-pane';

export type FileDropHit =
  /** The floating terminal is open: it covers the window and has the focus. */
  | { at: 'floating' }
  /** `work`: over the work area of a pane that also shows a terminal. */
  | { at: 'pane'; workspaceId: string; paneId: string; work: boolean }
  /** Beside every pane: sidebar, title bar. */
  | { at: 'elsewhere' };

export interface FileDropTarget {
  kind: 'terminal' | 'chat' | 'remote';
  /** The pane that takes it, or FLOATING_DROP_ID. */
  paneId: string;
  workspaceId?: string;
  surfaceId?: string;
  ptyId: string;
  /** Dropped on the pane itself, which then becomes the active one. */
  onPane: boolean;
}

/** What is under the pointer, from the drag event's own target. */
export function fileDropHit(target: EventTarget | null): FileDropHit {
  const el = target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
  if (el?.closest('[data-floating-pane]')) return { at: 'floating' };
  const root = el?.closest<HTMLElement>('[data-pane-root]');
  if (!el || !root?.dataset.paneRoot) return { at: 'elsewhere' };
  return {
    at: 'pane',
    workspaceId: root.dataset.paneWorkspace ?? '',
    paneId: root.dataset.paneRoot,
    work: el.closest('[data-work-tabs],[data-split-work]') !== null,
  };
}

export interface FileDropState {
  workspaces: Workspace[];
  activeWorkspaceId: string;
  chatViewEnabled: boolean;
  floatingPanePtyId: string | null;
  appRoute: string;
  inspectModeActive: boolean;
}

/** The tab a hit pane shows under the pointer. Beside a work area its terminal
 *  stays on screen without being the active tab. */
function surfaceUnder(leaf: PaneLeaf, work: boolean): Surface | undefined {
  const active = leaf.surfaces.find((s) => s.id === leaf.activeSurfaceId);
  const split = leaf.surfaces.some((s) => isWorkSurfaceType(s.surfaceType))
    && leaf.surfaces.some((s) => isTerminalKindSurfaceType(s.surfaceType));
  if (!split) return active;
  return work ? undefined : splitShownTerminal(leaf);
}

/** Who takes the file. Null: nobody, and never the focused pane instead. */
export function resolveFileDrop(state: FileDropState, hit: FileDropHit): FileDropTarget | null {
  if (hit.at === 'floating') {
    const ptyId = state.floatingPanePtyId;
    return ptyId ? { kind: 'terminal', paneId: FLOATING_DROP_ID, ptyId, onPane: false } : null;
  }
  // Another page covers the panes (WorkspaceViewport's selectRailCovered): a
  // path would be typed where nobody sees it.
  if (state.appRoute !== 'workspaces' && !state.inspectModeActive) return null;
  const onPane = hit.at === 'pane';
  const ws = state.workspaces.find((w) => w.id === (onPane ? hit.workspaceId : state.activeWorkspaceId));
  const leaf = ws && findLeaf(ws.rootPane, onPane ? hit.paneId : ws.activePaneId);
  if (!leaf) return null;
  const surface = onPane ? surfaceUnder(leaf, hit.work) : leaf.surfaces.find((s) => s.id === leaf.activeSurfaceId);
  if (!surface) return null;
  const target = { paneId: leaf.id, workspaceId: ws.id, surfaceId: surface.id, ptyId: surface.ptyId, onPane };
  if (surface.surfaceType === 'remote-terminal') return { kind: 'remote', ...target };
  // An editor, a diff, a browser, a placeholder, or a terminal still starting.
  if (!isTerminalSurfaceType(surface.surfaceType) || !surface.ptyId) return null;
  const chat = (surface.viewMode === 'chat' && state.chatViewEnabled) || isChatV2Covering(surface.ptyId);
  return { kind: chat ? 'chat' : 'terminal', ...target };
}

/** Typing goes on in the pane that took the file, also when it was the active one already. */
function focusTarget(target: FileDropTarget): void {
  if (target.kind === 'chat') { focusChatComposer(target.ptyId); return; }
  if (target.kind === 'terminal') { terminalRegistry.get(target.ptyId)?.focus(); return; }
  // A mirror is in no registry: its shown terminal's own input.
  const root = Array.from(document.querySelectorAll<HTMLElement>('[data-pane-root]'))
    .find((el) => el.dataset.paneRoot === target.paneId && el.dataset.paneWorkspace === target.workspaceId);
  Array.from(root?.querySelectorAll<HTMLElement>('.xterm-helper-textarea') ?? [])
    .find((el) => el.offsetParent !== null)?.focus();
}

export function deliverFileDrop(target: FileDropTarget, paths: string[], registerDrop: RegisterDrop): void {
  if (target.onPane && target.workspaceId) {
    const store = useStore.getState();
    // Another workspace on the screen (multiview) becomes the active one too.
    if (store.activeWorkspaceId !== target.workspaceId) store.setActiveWorkspace(target.workspaceId);
    store.focusPaneSurface(target.workspaceId, target.paneId, target.surfaceId);
  }
  if (target.onPane || target.paneId === FLOATING_DROP_ID) focusTarget(target);

  // Another PC's pane: a dropped path names a file on this machine, so the
  // mirror showing it uploads the files to that PC and types their paths there.
  if (target.kind === 'remote') {
    if (!deliverMirrorDrop(target.surfaceId ?? '', registerDrop)) {
      showRemoteSendNotice('not-connected', translate('remote.hostFallback'));
    }
    return;
  }
  // Chat view shows the drop as a composer chip; typing the path into the
  // hidden terminal would attach it where the user cannot see it. With no
  // composer to take it, the drop is dropped — never typed into the PTY.
  if (target.kind === 'chat') {
    deliverChatDrop(target.ptyId, paths);
    return;
  }
  const text = paths.map((p) => (p.includes(' ') ? `"${p}"` : p)).join(' ');
  // Route the joined path string through the paste chunker. Single-file
  // drops fit easily in one write, but a multi-file drop with long
  // Windows paths (UNC, OneDrive, long-form Program Files) can blow
  // through the main process's 100KB silent backstop. Chunking also
  // paces the IPC writes so the conpty input pipe drains between
  // sends. No bracketed-paste markers — drag-drop targets the prompt,
  // not a paste-aware foreground app.
  void pastePtyChunked(
    (d) => window.electronAPI.pty.write(target.ptyId, d),
    text,
    null,
  ).catch((err) => console.error('[wmux:drag-drop] chunk write failed:', err));
}
