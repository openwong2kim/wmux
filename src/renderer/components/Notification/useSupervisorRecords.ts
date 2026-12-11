// ─── The task supervisor's records (main/a2a/taskSupervisorInbox.ts) ──────
//
// Read while the Inbox is open: on open, and again when main says a record
// was added. A mark shows at once and is then read back.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ElectronAPI } from '../../../preload/preload';
import type { TaskSupervisorInboxMarkOp, TaskSupervisorInboxRecord } from '../../../shared/a2aTaskSupervisor';

type FanoutBridge = Partial<Pick<ElectronAPI['fanout'], 'taskSupervisorRecords' | 'markTaskSupervisorRecords' | 'onTaskSupervisorRecord'>>;
// Read at each call: the preload bridge, or a test's stub.
const bridge = (): FanoutBridge => (globalThis as { electronAPI?: { fanout?: FanoutBridge } }).electronAPI?.fanout ?? {};

const NONE: readonly TaskSupervisorInboxRecord[] = [];

/** The records as a mark leaves them, before main answers. Pure. */
export function applySupervisorMark(records: readonly TaskSupervisorInboxRecord[], ids: readonly string[], op: TaskSupervisorInboxMarkOp): TaskSupervisorInboxRecord[] {
  const set = new Set(ids);
  if (op === 'archive') return records.filter((r) => !set.has(r.id));
  return records.map((r) => (set.has(r.id) ? { ...r, read: op === 'read' } : r));
}

export function useSupervisorRecords(open: boolean): {
  records: readonly TaskSupervisorInboxRecord[];
  mark: (ids: string[], op: TaskSupervisorInboxMarkOp) => void;
} {
  const [records, setRecords] = useState<readonly TaskSupervisorInboxRecord[]>(NONE);
  const live = useRef(false);
  // Bumped by every mark: a read that started before it is stale.
  const gen = useRef(0);

  const read = useCallback(async () => {
    const list = bridge().taskSupervisorRecords;
    if (!list) return;
    const at = gen.current;
    const got = await list().catch(() => null);
    if (!live.current || at !== gen.current || !Array.isArray(got)) return;
    setRecords(got);
  }, []);

  useEffect(() => {
    if (!open) return undefined;
    live.current = true;
    void read();
    const off = bridge().onTaskSupervisorRecord?.(() => { void read(); });
    return () => {
      live.current = false;
      off?.();
    };
  }, [open, read]);

  const mark = useCallback((ids: string[], op: TaskSupervisorInboxMarkOp) => {
    if (ids.length === 0) return;
    gen.current += 1;
    setRecords((prev) => applySupervisorMark(prev, ids, op));
    const send = bridge().markTaskSupervisorRecords;
    if (!send) return;
    void send(ids, op).catch(() => null).then(() => read());
  }, [read]);

  return { records, mark };
}
