import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJSONSync } from '../util/atomicWrite';
import { keptCopiesOf } from '../util/atomicWrite/quarantine';
import { isPlainObject, loadStore, type StoreLog } from '../a2aRemote/storeFile';
import {
  HELD_LIST_PAGE_MAX_CHARS,
  HELD_NAME_MAX,
  PENDING_DELIVERY_TTL_MS,
  PENDING_PER_PANE_CAP,
  PENDING_PER_TASK_CAP,
  PENDING_TASK_ROW_GRACE_MS,
  PENDING_TEXT_MAX,
  PENDING_TOTAL_CAP,
  type HeldDeliveryIdentity,
  type HeldDeliveryListEntry,
  type HeldDeliveryMarkResult,
  type HeldDeliveryOpts,
  type HeldDeliveryPutResult,
  type HeldDeliveryRecord,
} from '../../shared/heldDelivery';

/**
 * The daemon's copy of the deliveries main held for a busy pane
 * (shared/heldDelivery.ts), in `<wmux dir>/a2a/held-deliveries.json`, apart
 * from the task rows: the event log is never cut, and a text written there
 * would never leave the disk.
 *
 * Each copy carries the daemon's own stamp of the pane's agent: this run's
 * id, the agent's pid and that process's start. A copy from an earlier run is
 * dropped when the file is read, so a daemon restart drops them all.
 *
 * Read without the `.bak` fallback (storeFile.loadStore): an older generation
 * would bring back a delivery already typed. A corrupt file is set aside and
 * the store starts empty; an unreadable one leaves the store unavailable.
 */

export const HELD_DELIVERIES_FILE = 'held-deliveries.json';

/** The pane's agent process as the daemon stamps it. */
export interface HeldAgentStamp {
  pid: number;
  startedAt: number;
}

/** The pane's last conversation start (a session-start hook) the daemon saw:
 *  `seq` counts them per pane, `at` is when the last one came. */
export interface HeldSessionStart {
  seq: number;
  at: number;
}

interface StoredHeld extends HeldDeliveryRecord {
  /** Monotonic within the file: the list's cursor. */
  seq: number;
  runId: string;
  agentPid: number;
  agentStartedAt: number;
  /** The pane's session-start count when stamped (0: none seen yet). */
  sessionSeq: number;
  attemptedAt?: number;
}

interface HeldFileV1 {
  v: 1;
  entries: StoredHeld[];
}

/** A task's state for the store: null when it cannot be read. */
export type HeldTaskState = 'open' | 'ended' | 'missing' | null;

export interface HeldTaskPins {
  paneIds: string[];
  ptyIds: string[];
}

export interface HeldDeliveryStoreOptions {
  /** Directory holding the store, `<wmux dir>/a2a/`. */
  dir: string;
  /** This daemon run's id, minted once at boot. */
  runId: string;
  /** The task's state in the daemon's task rows. */
  taskState: (taskId: string) => HeldTaskState;
  /** The task's sender pane and receiver name, from its row. */
  taskSides?: (taskId: string) => { fromPaneId?: string; fromSurfaceId?: string; toName?: string } | undefined;
  /** The panes the task pins, if any. */
  taskPins?: (taskId: string) => HeldTaskPins | undefined;
  /** The pane session's incarnation while it is live (attached or detached); undefined when gone. */
  session: (ptyId: string) => { incarnationId: string | null } | undefined;
  /** The pane's live agent process, when its pid and start are known. Stamps
   *  it on first sight: the same process reads the same each time. */
  agentStamp: (ptyId: string) => HeldAgentStamp | undefined;
  /** The stamp already taken for the pane's live agent, without taking one. */
  currentStamp?: (ptyId: string) => HeldAgentStamp | undefined;
  /** The pane's last conversation start (`/clear`, `/resume`, a start); a
   *  newer one than the stamp's reads `changed`. */
  sessionStart?: (ptyId: string) => HeldSessionStart | undefined;
  now?: () => number;
  log?: StoreLog;
  /** Test seam; defaults to `atomicWriteJSONSync` (owner-only, 0o600). */
  write?: (filePath: string, data: unknown) => void;
}

const REASON_MAX = 64;
const ID_MAX = 256;

export class HeldDeliveryStore {
  readonly filePath: string;
  private entries: StoredHeld[] = [];
  private nextSeq = 1;
  private writable = true;
  private readonly now: () => number;
  private readonly log: StoreLog;
  private readonly write: (filePath: string, data: unknown) => void;

  constructor(private readonly opts: HeldDeliveryStoreOptions) {
    this.filePath = path.join(opts.dir, HELD_DELIVERIES_FILE);
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? ((): void => undefined);
    this.write = opts.write ?? ((p, d): void => atomicWriteJSONSync(p, d));
    this.load();
  }

  get size(): number {
    return this.entries.length;
  }

  /** Keep a copy of `rec`, stamped with the pane's agent now. An
   *  `attemptedAt` (a paste of it is running) is kept, and so is one the copy
   *  already has: a put never clears a paste mark. */
  put(rec: HeldDeliveryRecord, attemptedAt?: number): HeldDeliveryPutResult {
    if (!this.writable) return { ok: false, reason: 'unavailable' };
    if (rec.text.length > PENDING_TEXT_MAX) return { ok: false, reason: 'too-large' };
    if (this.opts.taskState(rec.taskId) === 'ended') return { ok: false, reason: 'task-ended' };
    const session = this.opts.session(rec.ptyId);
    if (!session?.incarnationId || session.incarnationId !== rec.incarnationId) return { ok: false, reason: 'identity-unknown' };
    const stamp = this.opts.agentStamp(rec.ptyId);
    if (!stamp) return { ok: false, reason: 'identity-unknown' };
    const prior = this.entries.find((e) => e.id === rec.id);
    const mark = prior?.attemptedAt ?? attemptedAt;
    const next: StoredHeld = {
      ...copyRecord(rec),
      seq: prior?.seq ?? this.nextSeq,
      runId: this.opts.runId,
      agentPid: stamp.pid,
      agentStartedAt: stamp.startedAt,
      sessionSeq: this.opts.sessionStart?.(rec.ptyId)?.seq ?? 0,
      ...(mark !== undefined ? { attemptedAt: mark } : {}),
    };
    if (prior) {
      // Stored again: it keeps its place, its age and any paste mark.
      return this.mutate(() => {
        this.entries = this.entries.map((e) => (e === prior ? {
          ...next,
          storedAt: prior.storedAt,
          ...(next.fromPaneId ?? prior.fromPaneId ? { fromPaneId: next.fromPaneId ?? prior.fromPaneId } : {}),
          ...(next.fromSurfaceId ?? prior.fromSurfaceId ? { fromSurfaceId: next.fromSurfaceId ?? prior.fromSurfaceId } : {}),
          ...(next.toName ?? prior.toName ? { toName: next.toName ?? prior.toName } : {}),
        } : e));
      }) ? { ok: true } : { ok: false, reason: 'unavailable' };
    }
    // At each cap the storing task gives up its own oldest copy there (the
    // rule pendingDeliveries keeps); with none of its own, nothing is kept.
    const own = this.entries.filter((e) => e.taskId === rec.taskId);
    const ownOnPane = own.filter((e) => e.ptyId === rec.ptyId);
    const onPane = this.entries.filter((e) => e.ptyId === rec.ptyId);
    const giveUp = new Set<StoredHeld>();
    const yieldOwn = (pool: StoredHeld[], ownPool: StoredHeld[], cap: number): boolean => {
      if (pool.filter((e) => !giveUp.has(e)).length < cap) return true;
      const oldest = ownPool.find((e) => !giveUp.has(e));
      if (!oldest) return false;
      giveUp.add(oldest);
      return true;
    };
    if (
      !yieldOwn(ownOnPane, ownOnPane, PENDING_PER_TASK_CAP) ||
      !yieldOwn(onPane, ownOnPane, PENDING_PER_PANE_CAP) ||
      !yieldOwn(this.entries, own, PENDING_TOTAL_CAP)
    ) {
      return { ok: false, reason: 'cap' };
    }
    if (!this.mutate(() => {
      this.entries = [...this.entries.filter((e) => !giveUp.has(e)), next];
      this.nextSeq = next.seq + 1;
    })) return { ok: false, reason: 'unavailable' };
    // The copies given up for this one: main keeps those in memory only.
    return giveUp.size > 0 ? { ok: true, evicted: [...giveUp].map((e) => e.id) } : { ok: true };
  }

  /** A paste of `id` starts now, while its pane still runs the agent it
   *  was stamped with; otherwise the copy is removed and the paste refused. */
  attempt(id: string): HeldDeliveryMarkResult {
    const e = this.entries.find((x) => x.id === id);
    // The conversation-start check guards the gap across an app restart only
    // (list): within a run main checks the pane's session starts itself, and
    // wmux's own fresh-context `/clear` must not drop the delivery.
    if (e && this.writable && this.identityOf(e, { sessions: false }) !== 'same') {
      return this.mutate(() => { this.entries = this.entries.filter((x) => x !== e); })
        ? { ok: false, reason: 'agent-changed' }
        : { ok: false, reason: 'unavailable' };
    }
    return this.mark(id, (x) => ({ ...x, attemptedAt: this.now() }));
  }

  /** `id` was refused with nothing pasted: it may be tried again. Main has
   *  just run the full gate on the pane, so the conversation start it saw
   *  then is the one the copy is stamped with. */
  settle(id: string, reason: string, opts?: HeldDeliveryOpts): HeldDeliveryMarkResult {
    return this.mark(id, (e) => {
      const next: StoredHeld = { ...e, reason, sessionSeq: this.opts.sessionStart?.(e.ptyId)?.seq ?? 0, ...(opts ? { opts: copyOpts(opts) } : {}) };
      delete next.attemptedAt;
      return next;
    });
  }

  /** Drop the copy `id`, or every copy of `taskId`. Returns how many went,
   *  or null when that could not be written (nothing went). */
  remove(by: { id: string } | { taskId: string }): number | null {
    const gone = this.entries.filter((e) => ('id' in by ? e.id === by.id : e.taskId === by.taskId));
    if (gone.length === 0) return 0;
    if (!this.writable) return null;
    return this.mutate(() => {
      this.entries = this.entries.filter((e) => !gone.includes(e));
    }) ? gone.length : null;
  }

  /** One page of copies, oldest first, after the copy `cursor` names (its
   *  `seq`: copies added or removed meanwhile never shift it), each with its
   *  identity now. */
  list(cursor = 0, maxChars = HELD_LIST_PAGE_MAX_CHARS): { entries: HeldDeliveryListEntry[]; next?: number } {
    const out: HeldDeliveryListEntry[] = [];
    let chars = 0;
    let last = cursor;
    for (const e of this.entries) {
      if (e.seq <= cursor) continue;
      const pin = this.opts.taskPins?.(e.taskId);
      // The sender pane and receiver name as kept, or from the task row now
      // (a new task's row may have landed after the copy was made).
      const sides = e.fromPaneId && e.toName ? undefined : this.opts.taskSides?.(e.taskId);
      const fromPaneId = e.fromPaneId ?? sides?.fromPaneId;
      const fromSurfaceId = e.fromPaneId ? e.fromSurfaceId : sides?.fromSurfaceId;
      const toName = e.toName ?? sides?.toName;
      const shown: HeldDeliveryListEntry = { ...copyRecord(e), ...(fromPaneId ? { fromPaneId } : {}), ...(fromSurfaceId ? { fromSurfaceId } : {}), ...(toName ? { toName } : {}), ...(e.attemptedAt !== undefined ? { attemptedAt: e.attemptedAt } : {}), identity: this.identityOf(e), ...(pin && (pin.paneIds.length > 0 || pin.ptyIds.length > 0) ? { pin } : {}) };
      const size = JSON.stringify(shown).length + 1;
      if (out.length > 0 && chars + size > maxChars) return { entries: out, next: last };
      out.push(shown);
      chars += size;
      last = e.seq;
    }
    return { entries: out };
  }

  /** Drop copies past their age, of a task that ended or is no longer
   *  listed, of a pane session that is gone, or from an earlier run. */
  sweep(): number {
    if (!this.writable) return 0;
    const now = this.now();
    const stale = this.entries.filter((e) => {
      if (e.runId !== this.opts.runId || now - e.storedAt >= PENDING_DELIVERY_TTL_MS) return true;
      const state = this.opts.taskState(e.taskId);
      if (state === 'ended' || (state === 'missing' && now - e.storedAt >= PENDING_TASK_ROW_GRACE_MS)) return true;
      return this.opts.session(e.ptyId) === undefined;
    });
    if (stale.length === 0) return 0;
    return this.mutate(() => {
      this.entries = this.entries.filter((e) => !stale.includes(e));
    }) ? stale.length : 0;
  }

  private identityOf(e: StoredHeld, { sessions = true }: { sessions?: boolean } = {}): HeldDeliveryIdentity {
    const session = this.opts.session(e.ptyId);
    if (!session) return 'gone';
    if (session.incarnationId !== e.incarnationId || e.runId !== this.opts.runId) return 'changed';
    // The conversation was started again (`/clear`, `/resume`) since the
    // stamp. One that had none yet takes its first start within the grace as
    // that same agent's (it was held before its hook came).
    const start = sessions ? this.opts.sessionStart?.(e.ptyId) : undefined;
    const firstOwnStart = e.sessionSeq === 0 && start?.seq === 1 && start.at - e.storedAt < PENDING_TASK_ROW_GRACE_MS;
    if (start && start.seq !== e.sessionSeq && !firstOwnStart) return 'changed';
    const now = (this.opts.currentStamp ?? this.opts.agentStamp)(e.ptyId);
    if (!now) return 'unknown';
    return now.pid === e.agentPid && now.startedAt === e.agentStartedAt ? 'same' : 'changed';
  }

  private mark(id: string, patch: (e: StoredHeld) => StoredHeld): HeldDeliveryMarkResult {
    if (!this.writable) return { ok: false, reason: 'unavailable' };
    const prior = this.entries.find((e) => e.id === id);
    if (!prior) return { ok: false, reason: 'unknown-id' };
    return this.mutate(() => {
      this.entries = this.entries.map((e) => (e === prior ? patch(e) : e));
    }) ? { ok: true } : { ok: false, reason: 'unavailable' };
  }

  /** Apply `change` and persist it; a failed write puts memory back. */
  private mutate(change: () => void): boolean {
    const before = this.entries;
    change();
    try {
      this.persist();
      return true;
    } catch (err) {
      this.entries = before;
      this.log('warn', `[a2a-held] could not write ${HELD_DELIVERIES_FILE}: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  private persist(): void {
    const file: HeldFileV1 = { v: 1, entries: this.entries };
    this.write(this.filePath, file);
    // No older generation stays on disk: a removed or typed text leaves it.
    this.unlinkQuietly(`${this.filePath}.bak`);
    for (const name of this.corruptCopies()) this.unlinkQuietly(path.join(this.opts.dir, name));
    // Nor the copies the writer keeps of a primary it could not judge good
    // (`corrupted/held-deliveries.json.<ts>.bak`, `.kept-<ts>`): this file's only.
    for (const kept of keptCopiesOf(this.filePath)) this.unlinkQuietly(kept);
  }

  private corruptCopies(): string[] {
    try {
      return fs.readdirSync(this.opts.dir).filter((n) => n.startsWith(`${HELD_DELIVERIES_FILE}.corrupt-`));
    } catch {
      return [];
    }
  }

  private unlinkQuietly(file: string): void {
    try {
      fs.unlinkSync(file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') this.log('warn', `[a2a-held] could not remove ${file}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private load(): void {
    const { value, writable } = loadStore({
      filePath: this.filePath,
      fileName: HELD_DELIVERIES_FILE,
      coerce: coerceFile,
      now: this.now,
      log: this.log,
      level: 'warn',
      emptyMeans: 'starting with no held deliveries',
    });
    this.writable = writable;
    if (!value) return;
    this.nextSeq = value.entries.reduce((m, e) => Math.max(m, e.seq), 0) + 1;
    // Copies from an earlier run (a daemon restart) and past their age go now,
    // so their text leaves the disk. They are gone from memory even when that
    // write fails (the next write drops them from the file): they never count
    // against the caps or come back.
    const now = this.now();
    const kept = value.entries.filter((e) => e.runId === this.opts.runId && now - e.storedAt < PENDING_DELIVERY_TTL_MS);
    this.entries = kept;
    if (kept.length !== value.entries.length) {
      const dropped = value.entries.length - kept.length;
      try {
        this.persist();
        this.log('info', `[a2a-held] dropped ${dropped} held deliveries from an earlier run or past their age`);
      } catch (err) {
        this.log('warn', `[a2a-held] dropped ${dropped} held deliveries from an earlier run or past their age, but could not rewrite ${HELD_DELIVERIES_FILE}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
}

function copyOpts(o: HeldDeliveryOpts): HeldDeliveryOpts {
  return {
    ...(o.newTask === true ? { newTask: true } : {}),
    ...(o.keepContext === 'open_a2a_task' ? { keepContext: 'open_a2a_task' as const } : {}),
    ...(typeof o.taskId === 'string' ? { taskId: o.taskId } : {}),
    ...(o.pane ? { pane: { workspaceId: o.pane.workspaceId, paneId: o.pane.paneId, surfaceId: o.pane.surfaceId } } : {}),
    ...(Array.isArray(o.senderTaskIds) ? { senderTaskIds: [...o.senderTaskIds] } : {}),
  };
}

function copyRecord(r: HeldDeliveryRecord): HeldDeliveryRecord {
  return {
    id: r.id,
    taskId: r.taskId,
    ptyId: r.ptyId,
    text: r.text,
    agent: r.agent,
    opts: copyOpts(r.opts),
    agentName: r.agentName,
    incarnationId: r.incarnationId,
    sessionStartAt: r.sessionStartAt,
    storedAt: r.storedAt,
    reason: r.reason,
    ...(r.fromPaneId ? { fromPaneId: r.fromPaneId } : {}),
    ...(r.fromSurfaceId ? { fromSurfaceId: r.fromSurfaceId } : {}),
    ...(r.toName ? { toName: r.toName } : {}),
  };
}

const isId = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= ID_MAX;
const isTime = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;

/** Validate the gate options of a held delivery (wire or file); null when malformed. */
export function parseHeldOpts(v: unknown): HeldDeliveryOpts | null {
  if (!isPlainObject(v)) return null;
  const { newTask, keepContext, taskId, pane, senderTaskIds } = v;
  if (newTask !== undefined && typeof newTask !== 'boolean') return null;
  if (keepContext !== undefined && keepContext !== 'open_a2a_task') return null;
  if (taskId !== undefined && !isId(taskId)) return null;
  if (pane !== undefined && (!isPlainObject(pane) || !isId(pane.workspaceId) || !isId(pane.paneId) || !isId(pane.surfaceId))) return null;
  if (senderTaskIds !== undefined && (!Array.isArray(senderTaskIds) || senderTaskIds.length > 8 || !senderTaskIds.every(isId))) return null;
  return copyOpts(v as HeldDeliveryOpts);
}

/** Validate one held record (wire or file); null when malformed. */
export function parseHeldRecord(v: unknown): HeldDeliveryRecord | null {
  if (!isPlainObject(v)) return null;
  const { id, taskId, ptyId, text, agent, opts, agentName, incarnationId, sessionStartAt, storedAt, reason, fromPaneId, fromSurfaceId, toName } = v;
  if (fromPaneId !== undefined && !isId(fromPaneId)) return null;
  if (fromSurfaceId !== undefined && !isId(fromSurfaceId)) return null;
  if (toName !== undefined && (typeof toName !== 'string' || toName.length === 0 || toName.length > HELD_NAME_MAX)) return null;
  if (!isId(id) || !isId(taskId) || !isId(ptyId) || typeof text !== 'string' || text.length === 0) return null;
  if (agent !== null && typeof agent !== 'string') return null;
  if (typeof agentName !== 'string' || !agentName || !isId(incarnationId)) return null;
  if (sessionStartAt !== null && !isTime(sessionStartAt)) return null;
  if (!isTime(storedAt) || typeof reason !== 'string' || !reason || reason.length > REASON_MAX) return null;
  const parsedOpts = parseHeldOpts(opts);
  if (!parsedOpts) return null;
  return copyRecord({
    id, taskId, ptyId, text, agent, opts: parsedOpts, agentName, incarnationId, sessionStartAt, storedAt, reason,
    ...(typeof fromPaneId === 'string' ? { fromPaneId } : {}),
    ...(typeof fromSurfaceId === 'string' ? { fromSurfaceId } : {}),
    ...(typeof toName === 'string' ? { toName } : {}),
  });
}

/** Whole-file validation: any bad entry rejects the file. */
function coerceFile(raw: unknown): HeldFileV1 | null {
  if (!isPlainObject(raw) || raw.v !== 1 || !Array.isArray(raw.entries)) return null;
  const out: StoredHeld[] = [];
  for (const e of raw.entries) {
    const rec = parseHeldRecord(e);
    if (!rec || !isPlainObject(e) || !isId(e.runId) || !isTime(e.agentPid) || !isTime(e.agentStartedAt)) return null;
    if (!isTime(e.seq) || !isTime(e.sessionSeq)) return null;
    if (e.attemptedAt !== undefined && !isTime(e.attemptedAt)) return null;
    out.push({ ...rec, seq: e.seq, runId: e.runId, agentPid: e.agentPid, agentStartedAt: e.agentStartedAt, sessionSeq: e.sessionSeq, ...(e.attemptedAt !== undefined ? { attemptedAt: e.attemptedAt } : {}) });
  }
  return { v: 1, entries: out };
}
