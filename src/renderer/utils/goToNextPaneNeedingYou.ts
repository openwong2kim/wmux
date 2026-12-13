import { useStore } from '../stores';
import { selectNextPaneNeedingYou } from '../stores/selectors/nextNeedingYou';
import { fleetTargetPtyId } from '../stores/selectors/fleet';
import { focusPaneByPtyId } from '../hooks/useNotificationListener';
import { t } from '../i18n';

/**
 * "Go to next pane needing you": focus the next pane waiting on the user, in
 * the order of `panesNeedingYou`, the way a Fleet row's jump does (a stashed
 * pane comes back, a background tab that is waiting is the one shown).
 * Pressing it again goes on to the one after. With nothing waiting, a short
 * toast says so. Returns whether a pane was focused.
 */
export function goToNextPaneNeedingYou(now: number = Date.now()): boolean {
  const next = selectNextPaneNeedingYou(useStore.getState(), now);
  if (!next) {
    useStore.getState().pushToast({ message: t('attention.nextNone'), level: 'info' });
    return false;
  }
  return focusPaneByPtyId(() => useStore.getState(), fleetTargetPtyId(next));
}
