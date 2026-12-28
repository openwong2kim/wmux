import { useEffect, useState, type RefObject } from 'react';
import type { FinishedPaneMode } from '../../../shared/finishedPane';
import { useStore } from '../../stores';
import { isStatusLit, onStatusBeat } from '../../utils/statusBlink';

/** "Whole pane, three times". */
const BLINKS = 3;

/** How often the person has seen a finished turn's pane blink, by ptyId. Kept
 *  outside the pane, so a remount (a changed layout, another workspace) does
 *  not start again; forgotten with the turn's status. */
const seen = new Map<string, number>();
let watching = false;
function remember(ptyId: string, count: number): void {
  seen.set(ptyId, count);
  if (watching) return;
  watching = true;
  useStore.subscribe((state, before) => {
    if (state.surfaceAgentStatus === before.surfaceAgentStatus) return;
    for (const id of [...seen.keys()]) if (!state.surfaceAgentStatus[id]) seen.delete(id);
  });
}

function onScreen(el: HTMLElement | null): boolean {
  if (!el) return false;
  return typeof el.checkVisibility === 'function' ? el.checkVisibility({ visibilityProperty: true }) : true;
}

/**
 * Whether a finished pane carries the fill that blinks over all of it
 * (`.pane-finished-fill`; the shared clock lights it). For `pane-three` it
 * counts the clock's beats while the pane is on the screen and ends after
 * three. The fill comes and goes between two beats, so no blink is cut short.
 */
export function useFinishedPaneFill(opts: {
  mode: FinishedPaneMode;
  /** The pane blinks as finished. */
  finished: boolean;
  ptyId: string | undefined;
  /** An element that is shown exactly while the pane is. */
  elementRef: RefObject<HTMLElement | null>;
}): boolean {
  const { mode, finished, ptyId, elementRef } = opts;
  const counting = finished && mode === 'pane-three' && !!ptyId;
  const [on, setOn] = useState(false);

  useEffect(() => {
    if (!counting || !ptyId) { setOn(false); return; }
    const wanted = () => (seen.get(ptyId) ?? 0) < BLINKS && onScreen(elementRef.current);
    let shown = !isStatusLit() && wanted();
    let lit = false;
    setOn(shown);
    return onStatusBeat((nowLit) => {
      if (nowLit) { lit = shown && onScreen(elementRef.current); return; }
      if (lit) remember(ptyId, (seen.get(ptyId) ?? 0) + 1);
      lit = false;
      shown = wanted();
      setOn(shown);
    });
  }, [counting, ptyId, elementRef]);

  return finished && (mode === 'pane' || (counting && on));
}
