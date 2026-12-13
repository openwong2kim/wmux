// Settings › Git safety "Fix cycles before asking you", mirrored from the
// renderer like "Show pull request status" (prStatusSetting.ts): when the
// session loads and on every change (IPC.PR_FIX_CYCLE_CAP).

import { PR_FIX_CYCLE_CAP_DEFAULT, clampPrFixCycleCap } from '../../shared/prFixCycleCap';

let cap = PR_FIX_CYCLE_CAP_DEFAULT;

export function prFixCycleCap(): number {
  return cap;
}

export function setPrFixCycleCap(value: unknown): void {
  cap = clampPrFixCycleCap(value);
}
