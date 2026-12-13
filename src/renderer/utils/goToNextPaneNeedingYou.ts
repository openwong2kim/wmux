import { useStore } from '../stores';
import { selectNextPaneNeedingYou, type NeedingYouCursor } from '../stores/selectors/nextNeedingYou';
import { fleetTargetPtyId } from '../stores/selectors/fleet';
import { focusPaneByPtyId } from '../hooks/useNotificationListener';
import { t } from '../i18n';

/** Where the last jump landed (see `pickNextNeedingYou`). */
let cursor: NeedingYouCursor | null = null;

/**
 * "Go to next pane needing you": focus the next pane waiting on the user, in
 * the order of `panesNeedingYou`, the way a Fleet row's jump does (a stashed
 * pane comes back, a background tab that is waiting is the tab shown, and
 * Fleet closes). Pressing it again goes on to the one after. With nothing
 * waiting, a short toast says so. Returns whether a pane was focused.
 */
export function goToNextPaneNeedingYou(now: number = Date.now()): boolean {
  const next = selectNextPaneNeedingYou(useStore.getState(), now, cursor);
  if (!next) {
    cursor = null;
    useStore.getState().pushToast({ message: t('attention.nextNone'), level: 'info' });
    return false;
  }
  const ptyId = fleetTargetPtyId(next.pane);
  if (!focusPaneByPtyId(() => useStore.getState(), ptyId)) return false;
  cursor = { tier: next.tier, stamp: next.stamp, ptyId };
  const state = useStore.getState();
  if (state.fleetViewVisible) state.setFleetViewVisible(false);
  return true;
}

/** Tests: forget the last jump. */
export function resetNextNeedingYouCursor(): void {
  cursor = null;
}
