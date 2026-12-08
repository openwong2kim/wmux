import { useEffect, useState } from 'react';
import type { AnsweredApprovalView } from '../../shared/answeredApproval';

/**
 * The permission dialogs answered recently (Fleet's Answered group), read
 * again on every daemon approval change. A failed read shows none.
 */
export function useAnsweredApprovals(): AnsweredApprovalView[] {
  const [rows, setRows] = useState<AnsweredApprovalView[]>([]);
  useEffect(() => {
    const api = window.electronAPI?.answeredApprovals;
    if (!api) return undefined;
    let alive = true;
    let seq = 0;
    const refresh = (): void => {
      const mine = ++seq;
      api.list()
        .then((list) => { if (alive && mine === seq) setRows(list); })
        .catch(() => { if (alive && mine === seq) setRows([]); });
    };
    refresh();
    const off = api.onChanged(refresh);
    return () => {
      alive = false;
      off();
    };
  }, []);
  return rows;
}
