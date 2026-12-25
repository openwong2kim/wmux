// Settings > Notifications > Finished pane: what blinks on a pane whose agent
// finished until the person visits it.

/** `border`: the border. `pane-three`: the whole pane three times, then the
 *  border. `pane`: the whole pane until it is visited. */
export const FINISHED_PANE_MODES = ['border', 'pane-three', 'pane'] as const;
export type FinishedPaneMode = (typeof FINISHED_PANE_MODES)[number];
export const DEFAULT_FINISHED_PANE: FinishedPaneMode = 'border';

/** Persisted values are whitelisted on load; anything else is the default. */
export function resolveFinishedPane(value: unknown): FinishedPaneMode {
  return FINISHED_PANE_MODES.includes(value as FinishedPaneMode) ? value as FinishedPaneMode : DEFAULT_FINISHED_PANE;
}
