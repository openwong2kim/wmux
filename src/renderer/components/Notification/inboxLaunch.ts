// ─── Settings › Notifications "Open the Inbox on launch" ─────────────────────
//
// Once the saved session is restored, the main window opens the Inbox once:
// on Catch up when there are new turns, else on the Inbox list. The peek is
// CATCHUP_LIST, which only reads; the seen marker moves when Catch up is
// actually shown (useCatchUp). Main answers that call only for the main
// window, so a refused (or absent) bridge means another window, which does
// nothing. A once-per-window flag keeps a renderer reload from opening it
// again, and a panel the person opened or closed meanwhile is left alone.
// A dialog on screen holds it: a press in that dialog would close the panel
// (an outside press) after Catch up had moved its marker.
import { useEffect } from 'react';
import { useStore } from '../../stores';
import { openModalLayerCount } from '../ui/modalLayer';
import type { CatchUpListResult } from '../../../shared/inboxCatchUp';

export type InboxLaunchView = 'inbox' | 'catchUp' | null;

/** What the window opens on at launch; null: nothing. Pure. */
export function inboxLaunchView(enabled: boolean, peek: CatchUpListResult | null): InboxLaunchView {
  if (!enabled) return null;
  // No bridge, or main refused the sender: not the main window.
  if (!peek || (!peek.ok && peek.code === 'refused')) return null;
  return peek.ok && peek.turns.length > 0 ? 'catchUp' : 'inbox';
}

export interface InboxLaunchDeps {
  enabled: () => boolean;
  /** CATCHUP_LIST, or null when this window has no such bridge. */
  peek: (() => Promise<CatchUpListResult>) | null;
  /** The panel's visibility now. */
  panelVisible: () => boolean;
  /** Calls back on every panel visibility change; returns the unsubscribe. */
  onPanelChange: (fn: () => void) => () => void;
  open: (view: 'inbox' | 'catchUp') => void;
  /** Claims this window's one launch check; false when it already ran. */
  claim: () => boolean;
  /** Gives the claim back, so the next clear screen checks again. */
  release: () => void;
  /** A dialog is on screen now (read live: one may have mounted this commit). */
  blocked: () => boolean;
}

/** Runs the launch check once per window. Resolves with what it opened. */
export async function runInboxLaunch(deps: InboxLaunchDeps): Promise<InboxLaunchView> {
  if (deps.blocked() || !deps.claim() || !deps.enabled()) return null;
  if (!deps.peek) return null;
  let touched = deps.panelVisible();
  const stop = deps.onPanelChange(() => { touched = true; });
  let peek: CatchUpListResult | null;
  try {
    peek = await deps.peek().catch(() => null);
  } finally {
    stop();
  }
  // A read that failed outright still opens the Inbox list in the main window.
  const view = inboxLaunchView(deps.enabled(), peek ?? { ok: false, code: 'unavailable', message: '' });
  if (view === null || touched) return null;
  // A dialog came up during the read: wait for the next clear screen.
  if (deps.blocked()) { deps.release(); return null; }
  deps.open(view);
  return view;
}

const LAUNCH_FLAG = 'wmux.inboxOnLaunch.checked';

function claimOnce(): boolean {
  try {
    if (window.sessionStorage.getItem(LAUNCH_FLAG)) return false;
    window.sessionStorage.setItem(LAUNCH_FLAG, '1');
  } catch {
    // No storage: the check still runs once per mount of the layout.
  }
  return true;
}

function releaseClaim(): void {
  try { window.sessionStorage.removeItem(LAUNCH_FLAG); } catch { /* nothing claimed */ }
}

type PeekBridge = { catchUpList?: () => Promise<CatchUpListResult> };

/** Wires the launch check to the store; `ready` turns on once the session is restored. */
export function useInboxOnLaunch(ready: boolean): void {
  useEffect(() => {
    if (!ready) return;
    const list = (globalThis as { electronAPI?: { factory?: PeekBridge } }).electronAPI?.factory?.catchUpList;
    void runInboxLaunch({
      enabled: () => useStore.getState().inboxOnLaunch,
      peek: list ? () => list() : null,
      panelVisible: () => useStore.getState().notificationPanelVisible,
      onPanelChange: (fn) => useStore.subscribe((s, prev) => {
        if (s.notificationPanelVisible !== prev.notificationPanelVisible) fn();
      }),
      open: (view) => useStore.getState().openNotificationPanelOn(view),
      claim: claimOnce,
      release: releaseClaim,
      blocked: () => openModalLayerCount() > 0,
    });
  }, [ready]);
}
