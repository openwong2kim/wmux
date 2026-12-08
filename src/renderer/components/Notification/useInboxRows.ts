// ─── What main gathers for the Inbox (shared/inbox.ts), while it is open ───
//
// Read on open, after each mark, and on every bot event or room card
// (coalesced): main pushes no inbox event of its own. One read at a time,
// one more queued. A mark shows at once and is then read back.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ElectronAPI } from '../../../preload/preload';
import { INBOX_LIMITS, type InboxMark, type InboxMarkPatch, type InboxRow } from '../../../shared/inbox';

type FactoryBridge = Partial<Pick<ElectronAPI['factory'], 'inboxList' | 'inboxMark' | 'onBotEvent'>>;
type RoomsBridge = Partial<Pick<ElectronAPI['rooms'], 'onEvent'>>;
type Bridges = { factory?: FactoryBridge; rooms?: RoomsBridge };
// Read at each call: the preload bridge, or a test's stub.
const bridges = (): Bridges => (globalThis as { electronAPI?: Bridges }).electronAPI ?? {};

/** A room card arriving moves the list a little later, once per burst. */
const COALESCE_MS = 250;

const NO_MARKS: Readonly<Record<string, InboxMark>> = {};
const NO_ROWS: readonly InboxRow[] = [];

/** The rows as a set of patches leaves them, before main answers. Pure. */
export function applyPatchesLocally(rows: readonly InboxRow[], patches: readonly InboxMarkPatch[]): InboxRow[] {
  const ops = new Map(patches.map((p) => [p.key, p.op] as const));
  const out: InboxRow[] = [];
  for (const row of rows) {
    const op = ops.get(row.key);
    if (!op || row.todo) { out.push(row); continue; }
    if (op === 'archive') continue;
    if (op === 'read') out.push({ ...row, read: true });
    else if (op === 'unread') out.push({ ...row, read: false });
    else out.push(row);
  }
  return out;
}

export function useInboxRows(open: boolean): {
  rows: readonly InboxRow[];
  marks: Readonly<Record<string, InboxMark>>;
  mark: (patches: InboxMarkPatch[]) => void;
} {
  const [rows, setRows] = useState<readonly InboxRow[]>(NO_ROWS);
  const [marks, setMarks] = useState<Readonly<Record<string, InboxMark>>>(NO_MARKS);
  const live = useRef(false);
  const running = useRef(false);
  const again = useRef(false);
  // Bumped by every mark: a list read that started before it is stale (it
  // would put back what the mark just took away) and is read again.
  const markGen = useRef(0);

  const read = useCallback(async () => {
    if (running.current) { again.current = true; return; }
    running.current = true;
    try {
      do {
        again.current = false;
        const gen = markGen.current;
        const list = bridges().factory?.inboxList;
        const r = list ? await list().catch(() => null) : null;
        if (!live.current) return;
        if (gen !== markGen.current) {
          again.current = true;
          continue;
        }
        if (r?.ok) {
          setRows(r.items);
          setMarks(r.marks);
        }
      } while (again.current && live.current);
    } finally {
      running.current = false;
    }
  }, []);

  useEffect(() => {
    if (!open) return undefined;
    live.current = true;
    void read();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const soon = () => {
      clearTimeout(timer);
      timer = setTimeout(() => void read(), COALESCE_MS);
    };
    const { factory, rooms } = bridges();
    const offBot = factory?.onBotEvent?.(soon);
    const offRoom = rooms?.onEvent?.(soon);
    return () => {
      live.current = false;
      clearTimeout(timer);
      offBot?.();
      offRoom?.();
    };
  }, [open, read]);

  const mark = useCallback((patches: InboxMarkPatch[]) => {
    if (patches.length === 0) return;
    markGen.current += 1;
    setRows((prev) => applyPatchesLocally(prev, patches));
    const send = bridges().factory?.inboxMark;
    if (!send) return;
    // Main takes at most PATCH_MAX patches a call.
    const calls: Promise<unknown>[] = [];
    for (let i = 0; i < patches.length; i += INBOX_LIMITS.PATCH_MAX) {
      calls.push(send(patches.slice(i, i + INBOX_LIMITS.PATCH_MAX)).catch(() => null));
    }
    void Promise.all(calls).then(() => read());
  }, [read]);

  return { rows, marks, mark };
}
