// ─── The task supervisor's records (main/a2a/taskSupervisorInbox.ts) ──────
//
// Read while the Inbox is open: on open, and again when main says a record
// was added. A mark shows at once and is then read back. The unread count
// rides the bell (useTaskSupervisorUnread): no toast, no OS notification,
// and no mute applies to it.
import { useCallback, useEffect, useRef, useState } from 'react';
import { useStore } from '../../stores';
import type { ElectronAPI } from '../../../preload/preload';
import type { TaskSupervisorInboxMarkOp, TaskSupervisorInboxRecord } from '../../../shared/a2aTaskSupervisor';

type FanoutBridge = Partial<Pick<ElectronAPI['fanout'], 'taskSupervisorRecords' | 'markTaskSupervisorRecords' | 'onTaskSupervisorRecord'>>;
// Read at each call: the preload bridge, or a test's stub.
const bridge = (): FanoutBridge => (globalThis as { electronAPI?: { fanout?: FanoutBridge } }).electronAPI?.fanout ?? {};

const NONE: readonly TaskSupervisorInboxRecord[] = [];

const unreadOf = (records: readonly TaskSupervisorInboxRecord[]): number => records.filter((r) => !r.read).length;

/** The bell's count of unread records: read at mount and whenever main adds one. Mounted once (AppLayout). */
export function useTaskSupervisorUnread(): void {
  useEffect(() => {
    const api = bridge();
    if (!api.taskSupervisorRecords) return undefined;
    let alive = true;
    const read = () => {
      void api.taskSupervisorRecords?.().then(
        (list) => { if (alive && Array.isArray(list)) useStore.getState().setTaskSupervisorUnread(unreadOf(list)); },
        () => undefined,
      );
    };
    const off = api.onTaskSupervisorRecord?.(read);
    read();
    return () => {
      alive = false;
      off?.();
    };
  }, []);
}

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
  // Set by a read that succeeded since the Inbox opened: until then `records`
  // is empty or a previous visit's list, and the bell keeps main's count.
  const [loaded, setLoaded] = useState(false);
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
    setLoaded(true);
  }, []);

  // What the Inbox shows (marks included) is what the bell counts.
  useEffect(() => {
    if (open && loaded) useStore.getState().setTaskSupervisorUnread(unreadOf(records));
  }, [open, loaded, records]);

  useEffect(() => {
    if (!open) return undefined;
    live.current = true;
    void read();
    const off = bridge().onTaskSupervisorRecord?.(() => { void read(); });
    return () => {
      live.current = false;
      setLoaded(false);
      off?.();
    };
  }, [open, read]);

  const mark = useCallback((ids: string[], op: TaskSupervisorInboxMarkOp) => {
    if (ids.length === 0) return;
    gen.current += 1;
    setRecords((prev) => applySupervisorMark(prev, ids, op));
    const send = bridge().markTaskSupervisorRecords;
    if (!send) return;
    // The bell follows main even when the Inbox closed meanwhile (Enter on a
    // row marks it and opens Settings): only the list read needs it open.
    void send(ids, op).catch(() => null).then(async () => {
      const at = gen.current;
      const got = await bridge().taskSupervisorRecords?.().catch(() => null);
      if (at !== gen.current || !Array.isArray(got)) return;
      useStore.getState().setTaskSupervisorUnread(unreadOf(got));
      if (live.current) {
        setRecords(got);
        setLoaded(true);
      }
    });
  }, []);

  return { records, mark };
}
