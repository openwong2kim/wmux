// ─── Settings › Notifications "Open the Inbox on launch" ─────────────────────
//
// Once the saved session is restored, the main window opens the Inbox once:
// on Catch up when there are new turns, else on the Inbox list. The peek is
// CATCHUP_LIST, which only reads; the seen marker moves when Catch up is
// actually shown (useCatchUp). Main answers that call only for the main
// window, so a refused (or absent) bridge means another window, which does
// nothing. A once-per-window flag keeps a renderer reload from opening it
// again, and a panel the person opened or closed meanwhile is left alone.
// A hidden window, a dialog, Settings or the command palette holds it (a
// press in a dialog would close the panel after Catch up had moved its
// marker; a hidden window would have it move over rows nobody saw), and past
// LAUNCH_WINDOW_MS from the restore it gives up rather than open mid-work.
import { useEffect, useRef } from 'react';
import { useStore } from '../../stores';
import { openModalLayerCount } from '../ui/modalLayer';
import { windowDisplayedStore } from '../../hooks/useWindowDisplayed';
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
  /** A dialog, Settings or the palette is on screen now (read live: a dialog
   *  may have mounted in this same commit). */
  blocked: () => boolean;
  /** The launch moment has passed: the screen cleared too late to open. */
  expired: () => boolean;
  /** The caller stopped wanting this run (unmounted, or the gate closed). */
  cancelled: () => boolean;
  /** Main's answer now: is the window on screen (not minimized, hidden or
   *  locked)? Asked fresh, since the shared store starts optimistic. */
  displayed: () => Promise<boolean>;
}

/** How long after the saved session is restored the launch open may still happen. */
export const LAUNCH_WINDOW_MS = 60_000;

/** Runs the launch check once per window. Resolves with what it opened. */
export async function runInboxLaunch(deps: InboxLaunchDeps): Promise<InboxLaunchView> {
  if (deps.blocked()) return null;
  if (!deps.claim() || !deps.enabled() || deps.expired()) return null;
  if (!deps.peek) return null;
  let touched = deps.panelVisible();
  const stop = deps.onPanelChange(() => { touched = true; });
  let peek: CatchUpListResult | null;
  let shown: boolean;
  try {
    [peek, shown] = await Promise.all([deps.peek().catch(() => null), deps.displayed().catch(() => true)]);
  } finally {
    stop();
  }
  // A rejected call is not known to be the main window: nothing opens.
  const view = inboxLaunchView(deps.enabled(), peek);
  if (view === null || touched) return null;
  // Something came up during the read, or the window is not on screen:
  // wait for the next clear screen.
  if (deps.cancelled() || deps.blocked() || !shown) { deps.release(); return null; }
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
type DisplayedBridge = { isDisplayed?: () => Promise<boolean> };

/**
 * Wires the launch check to the store. `restored`: the saved session is in
 * the store (the launch window starts then); `ready`: nothing else holds the
 * screen.
 */
export function useInboxOnLaunch(restored: boolean, ready: boolean): void {
  const restoredAt = useRef<number | null>(null);
  if (restored && restoredAt.current === null) restoredAt.current = Date.now();
  useEffect(() => {
    if (!ready || restoredAt.current === null) return undefined;
    const since = restoredAt.current;
    let cancelled = false;
    const list = (globalThis as { electronAPI?: { factory?: PeekBridge } }).electronAPI?.factory?.catchUpList;
    // The window may show later than the gate opens: try again when it does.
    const attempt = () => void runInboxLaunch({
      enabled: () => useStore.getState().inboxOnLaunch,
      peek: list ? () => list() : null,
      panelVisible: () => useStore.getState().notificationPanelVisible,
      onPanelChange: (fn) => useStore.subscribe((s, prev) => {
        if (s.notificationPanelVisible !== prev.notificationPanelVisible) fn();
      }),
      open: (view) => useStore.getState().openNotificationPanelOn(view),
      claim: claimOnce,
      release: releaseClaim,
      blocked: () => {
        const s = useStore.getState();
        // A minimized, hidden-to-tray or locked window has not shown anything
        // yet: Catch up would move its marker over rows nobody saw. Main's
        // displayed bit, not visibilityState (occlusion-driven on Windows).
        return !windowDisplayedStore.get()
          || openModalLayerCount() > 0 || s.settingsPanelVisible || s.commandPaletteVisible;
      },
      expired: () => Date.now() - since > LAUNCH_WINDOW_MS,
      cancelled: () => cancelled,
      displayed: async () => {
        const api = (globalThis as { electronAPI?: { window?: DisplayedBridge } }).electronAPI?.window;
        return api?.isDisplayed ? (await api.isDisplayed()) === true : windowDisplayedStore.get();
      },
    });
    attempt();
    // Try again when the window shows, or when the palette or Settings
    // closes (neither is a modal layer, so `ready` does not see them).
    const offDisplayed = windowDisplayedStore.subscribe(attempt);
    const offStore = useStore.subscribe((s, prev) => {
      if ((prev.commandPaletteVisible && !s.commandPaletteVisible)
        || (prev.settingsPanelVisible && !s.settingsPanelVisible)) attempt();
    });
    return () => {
      cancelled = true;
      offDisplayed();
      offStore();
    };
  }, [ready]);
}
