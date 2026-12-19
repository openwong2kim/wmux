import { useEffect, useState } from 'react';
import type { PlanApprovalView } from '../../shared/planApproval';

const NONE: PlanApprovalView[] = [];
const UNREAD: PlanApprovalsRead = { plans: NONE, settled: false };

/** The plan dialogs, and whether the first read has answered yet. */
export interface PlanApprovalsRead {
  plans: PlanApprovalView[];
  /** True once the first read since `enabled` turned on resolved or failed. */
  settled: boolean;
}

/**
 * Claude's pending plan dialogs (Fleet's Plan cards), read again on every
 * daemon approval change. A failed read shows none: a card must never stay up
 * for a dialog nobody can confirm is still there.
 *
 * `enabled` false reads nothing and returns none, unsettled, so a surface
 * that is not on screen (the Inbox while it is closed) holds no
 * subscription. `settled` lets a caller wait for the first answer before it
 * lists what a plan would stand for (the Inbox's prompt to-dos).
 */
export function usePlanApprovalsRead(enabled = true): PlanApprovalsRead {
  const [read, setRead] = useState<PlanApprovalsRead>(UNREAD);
  useEffect(() => {
    if (!enabled) {
      setRead(UNREAD);
      return undefined;
    }
    const api = window.electronAPI?.planApprovals;
    // No plan feed at all: there is nothing to wait for.
    if (!api) {
      setRead({ plans: NONE, settled: true });
      return undefined;
    }
    let alive = true;
    let seq = 0;
    const refresh = (): void => {
      const mine = ++seq;
      api.list()
        .then((list) => { if (alive && mine === seq) setRead({ plans: list, settled: true }); })
        .catch(() => { if (alive && mine === seq) setRead({ plans: NONE, settled: true }); });
    };
    refresh();
    const off = api.onChanged(refresh);
    return () => {
      alive = false;
      off();
    };
  }, [enabled]);
  // Disabled reads as none from its first render, before the effect drops them.
  return enabled ? read : UNREAD;
}

/** The plan dialogs alone (see usePlanApprovalsRead). */
export function usePlanApprovals(enabled = true): PlanApprovalView[] {
  return usePlanApprovalsRead(enabled).plans;
}
