// Local A2A deliveries the gate could not check, kept to type later.
//
// A delivery refused with `gate_unavailable` (main could not rule out a
// folder-trust prompt), `usage_limited` (the pane is held until its limit
// resets) or `fresh_context_busy` (another delivery held the pane) is not
// about a person or a dialog: the pane may well take it a little later. Main
// keeps it here, the same text for the same task and pane once, and types it
// when the pane's agent stops or on the next sweep, through the full delivery
// gate each time. Everything a send checks is checked again then: the owner
// lane, read fresh from the daemon's task rows; a person typing; an approval.
// The task itself is stored in the daemon from the start, so the receiver can
// read it at any time with a2a_task_query. The queue lives in main's memory;
// with `deps.held` the daemon keeps a copy of each entry too
// (shared/heldDelivery.ts), so an app restart takes back the ones whose pane
// still runs the same agent process. Without the daemon (or with one that
// cannot stamp the pane's agent) an entry is kept in memory only.
//
// Bounds, after the remote held units (a2aRemote/held.ts): at most
// PER_TASK_CAP entries per task and pane, PER_PANE_CAP per pane and TOTAL_CAP
// in all. Past a cap the storing task gives up its own oldest entry; with
// none of its own there, the new one is not stored (never another sender's).
// Each entry is dropped PENDING_DELIVERY_TTL_MS after it was stored.

import { randomUUID } from 'node:crypto';
import type { GatedSubmitOptions, GatedSubmitRefusal, GatedSubmitResult } from '../../../shared/ptyMessageDelivery';
import {
  PENDING_DELIVERY_TTL_MS,
  PENDING_FIRST_RETRY_MS,
  PENDING_PER_PANE_CAP,
  PENDING_PER_TASK_CAP,
  PENDING_SWEEP_MS,
  PENDING_TASK_ROW_GRACE_MS,
  PENDING_TOTAL_CAP,
  type HeldDeliveryCount,
  type HeldDeliveryListEntry,
  type HeldDeliveryListResult,
  type HeldDeliveryMarkResult,
  type HeldDeliveryPutResult,
  type HeldDeliveryRecord,
} from '../../../shared/heldDelivery';

export {
  PENDING_DELIVERY_TTL_MS,
  PENDING_FIRST_RETRY_MS,
  PENDING_PER_PANE_CAP,
  PENDING_PER_TASK_CAP,
  PENDING_SWEEP_MS,
  PENDING_TASK_ROW_GRACE_MS,
  PENDING_TEXT_MAX,
  PENDING_TOTAL_CAP,
} from '../../../shared/heldDelivery';

export interface PendingDelivery {
  /** The daemon task the text belongs to. */
  taskId: string;
  ptyId: string;
  text: string;
  agent: string | null;
  /** The gate options to retry with: the task named for the sender check
   *  only when the send had a sender record, a new task's fresh-context
   *  fields kept. */
  opts: GatedSubmitOptions;
  /** The pane's agent at the refusal: its name, its pane session, and the
   *  time of its agent's last session-start hook (null without one). */
  agentName: string;
  incarnationId: string;
  sessionStartAt: number | null;
  storedAt: number;
  /** The pane's last refusal of it. */
  reason: GatedSubmitRefusal['reason'];
  /** When the pane first read as gone, while that lasts. */
  goneSince?: number;
  /** Its id in the daemon's copy; set when it is stored. */
  id?: string;
  /** Whether the daemon keeps a copy: `unknown` after a put that did not
   *  answer (it may have one). Absent while the first put runs. */
  persisted?: 'yes' | 'no' | 'unknown';
  /** The daemon put running for it, if any. */
  persisting?: Promise<void>;
  /** Taken back after an app restart: the panes its task pins, which it is
   *  typed into only. */
  pin?: { paneIds: string[]; ptyIds: string[] };
}

/** The daemon's copy of the stored deliveries (input.rpc wires it). `put`
 *  resolves `{ ok: false }` when the daemon cannot keep it (not connected, an
 *  older daemon, no stamp for the pane's agent) and throws when the answer is
 *  unknown (a timeout). */
export interface PendingDeliveryDaemon {
  put: (rec: HeldDeliveryRecord) => Promise<HeldDeliveryPutResult>;
  attempt: (id: string) => Promise<HeldDeliveryMarkResult>;
  settle: (id: string, reason: string, opts: GatedSubmitOptions) => Promise<HeldDeliveryMarkResult>;
  remove: (id: string) => Promise<void>;
  list: (cursor?: number) => Promise<HeldDeliveryListResult>;
}

/** What started a retry, named in the log line of a delivery it typed. */
export type PendingRetryTrigger = 'naming' | '+5s' | 'stop' | 'sweep' | 'queued' | 'call';

export type PendingDropReason = 'cap' | 'expired' | 'task ended' | 'pane gone' | 'agent changed' | 'refused' | 'withdrawn' | 'no longer kept by the daemon';

/**
 * A stored delivery's task now: `ended` = listed in an ended state;
 * `missing` = not listed; null when that cannot be read, or the daemon
 * withholds the task from the receiving side for now.
 */
export type PendingTaskState = 'open' | 'ended' | 'missing' | 'pane gone' | null;

/**
 * Refusals that leave the pane as it was and that the pane can outgrow: a
 * stored delivery refused with one of these is tried again. Any other
 * refusal, or one after a paste, wrote something into the pane or will not
 * change by waiting, so the entry is dropped rather than repeat it.
 */
const RETRYABLE: ReadonlySet<GatedSubmitRefusal['reason']> = new Set<GatedSubmitRefusal['reason']>([
  'gate_unavailable',
  'usage_limited',
  'user_typing',
  'approval_pending',
  'fresh_context_busy',
  'agent_unverified',
  'deadline',
]);

export interface PendingDeliveryDeps {
  /** The full delivery gate and write; it refuses as `agent_changed` when
   *  the pane's agent is not the one the entry was stored for. */
  submit: (entry: PendingDelivery) => Promise<GatedSubmitResult>;
  /** The task's state, read from the daemon's task rows. */
  taskState: (entry: PendingDelivery) => Promise<PendingTaskState>;
  log: (line: string) => void;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => { cancel: () => void };
  /** Runs `fn` once after `ms` (the early try). */
  setOnce?: (fn: () => void, ms: number) => void;
  /** The daemon's copy; without it the queue is memory-only. */
  held?: PendingDeliveryDaemon;
  /** Called after what is stored changed (the held chips). */
  onChange?: () => void;
}

/** Waits before the first daemon read after a start is tried again. */
const RESTORE_RETRY_MS: readonly number[] = [2_000, 5_000, 15_000, 30_000];

const defaultOnce = (fn: () => void, ms: number): void => {
  setTimeout(fn, ms).unref?.();
};

const defaultTimer = (fn: () => void, ms: number): { cancel: () => void } => {
  const t = setInterval(fn, ms);
  t.unref?.();
  return { cancel: () => clearInterval(t) };
};

/** Drop what is stored for `taskId`: its send turned out not to stand. */
export function withdrawStoredDeliveries(taskId: string): void {
  PendingDeliveries.active?.withdraw(taskId);
}

export class PendingDeliveries {
  /** The queue main runs (one per app); a2a.rpc withdraws through it. */
  static active: PendingDeliveries | null = null;
  /** Oldest first. */
  private entries: PendingDelivery[] = [];
  private readonly busy = new Set<string>();
  /** Panes whose early try came while another retry ran there. It runs once
   *  that retry's entry is no longer kept (typed, or dropped for a reason of
   *  its own: its task ended, it expired), so the next entry is due. When the
   *  entry is still kept, the refusal was about the pane (no agent, the gate,
   *  a person typing) and the next entry would meet it too: it does not run,
   *  and that entry stays stored for the Stop or the sweep. */
  private readonly earlyWaiting = new Set<string>();
  private timer: { cancel: () => void } | null = null;
  private readonly now: () => number;
  /** A daemon list has been read since this app started (restoreFromDaemon). */
  private restored = false;
  /** The restore running now, shared by a call made meanwhile. */
  private restoring: Promise<void> | null = null;
  /** Failed first reads so far: each is tried again, a little later, a few times. */
  private restoreFailures = 0;
  /** Copies the daemon may still keep whose remove did not go through. */
  private readonly owedRemoves = new Set<string>();

  constructor(private readonly deps: PendingDeliveryDeps) {
    this.now = deps.now ?? Date.now;
    PendingDeliveries.active = this;
  }

  get size(): number {
    return this.entries.length;
  }

  /** Keep `entry`; false when it is not kept. The same text already kept
   *  for the same task and pane keeps its place and age (it may be being
   *  typed right now) and takes the pane's agent as it is now. */
  store(entry: PendingDelivery): boolean {
    const prior = this.entries.find((e) => e.taskId === entry.taskId && e.ptyId === entry.ptyId && e.text === entry.text);
    if (prior) {
      prior.agentName = entry.agentName;
      prior.incarnationId = entry.incarnationId;
      prior.sessionStartAt = entry.sessionStartAt;
      // Stored again after its fresh-context step ran: the step is not run again.
      if (!entry.opts.newTask && prior.opts.newTask) {
        const rest = { ...prior.opts };
        delete rest.newTask;
        delete rest.keepContext;
        prior.opts = rest;
      }
      this.persist(prior);
      return true;
    }
    const own = this.entries.filter((e) => e.taskId === entry.taskId);
    const ownOnPane = own.filter((e) => e.ptyId === entry.ptyId);
    const onPane = this.entries.filter((e) => e.ptyId === entry.ptyId);
    // At each cap the storing task gives up its own oldest entry there.
    const giveUp = new Set<PendingDelivery>();
    const yieldOwn = (pool: PendingDelivery[], ownPool: PendingDelivery[], cap: number): boolean => {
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
      this.deps.log(`[delivery] did not store task ${JSON.stringify(entry.taskId)} for pane ${JSON.stringify(entry.ptyId)}: as many messages wait as are kept`);
      return false;
    }
    for (const e of giveUp) this.drop(e, 'cap');
    entry.id ??= randomUUID();
    this.entries.push(entry);
    this.deps.log(`[delivery] stored task ${JSON.stringify(entry.taskId)} for pane ${JSON.stringify(entry.ptyId)}; it is typed when the pane can take it`);
    this.arm(entry);
    this.persist(entry);
    this.deps.onChange?.();
    return true;
  }

  /** The sweep timer and the entry's early try. */
  private arm(entry: PendingDelivery): void {
    this.timer ??= (this.deps.setTimer ?? defaultTimer)(() => void this.sweep(), PENDING_SWEEP_MS);
    (this.deps.setOnce ?? defaultOnce)(() => {
      if (this.entries.includes(entry)) void this.retry(entry.ptyId, '+5s');
    }, PENDING_FIRST_RETRY_MS);
  }

  /** Ask the daemon to keep (or re-stamp) a copy of `entry`, after any put
   *  already running for it. */
  private persist(entry: PendingDelivery): void {
    const held = this.deps.held;
    if (!held || !entry.id) return;
    const id = entry.id;
    const again = entry.persisted !== undefined || entry.persisting !== undefined;
    entry.persisting = (entry.persisting ?? Promise.resolve()).then(async () => {
      if (!this.entries.includes(entry)) return;
      let res: HeldDeliveryPutResult;
      try {
        res = await held.put(recordOf(entry, id));
      } catch (err) {
        // No answer: the daemon may keep it, so every paste is marked first.
        entry.persisted = 'unknown';
        this.deps.log(`[delivery] could not confirm the daemon keeps stored task ${JSON.stringify(entry.taskId)} for pane ${JSON.stringify(entry.ptyId)} (${err instanceof Error ? err.message : String(err)}); it is marked before each try`);
        return;
      }
      if (res.ok) {
        entry.persisted = 'yes';
      } else if (again && entry.persisted !== 'no') {
        // Its earlier copy goes; until the daemon says it has none, each
        // paste is still marked first (the remove may not land).
        this.removeCopy(id);
        entry.persisted = 'unknown';
        this.deps.log(`[delivery] the daemon did not take stored task ${JSON.stringify(entry.taskId)} for pane ${JSON.stringify(entry.ptyId)} again (${res.reason}); its copy is removed`);
      } else {
        entry.persisted = 'no';
        this.deps.log(`[delivery] stored task ${JSON.stringify(entry.taskId)} for pane ${JSON.stringify(entry.ptyId)} in memory only (${res.reason}): an app restart loses it`);
      }
      // Typed or dropped while the put ran: its copy goes too.
      if (!this.entries.includes(entry) && entry.persisted !== 'no') this.removeCopy(id);
    });
  }

  private removeCopy(id: string): void {
    const held = this.deps.held;
    if (!held) return;
    held.remove(id).then(() => { this.owedRemoves.delete(id); }, () => { this.owedRemoves.add(id); });
  }

  /** Mark a paste of `entry` as starting, in the daemon's copy. False when
   *  that could not be marked: the pass is skipped, so an app that stops
   *  mid-paste never types it again. */
  private async markAttempt(entry: PendingDelivery): Promise<boolean> {
    const held = this.deps.held;
    if (!held || !entry.id) return true;
    await entry.persisting;
    if (entry.persisted === 'no') return true;
    const res = await held.attempt(entry.id).catch(() => null);
    if (res?.ok) return true;
    if (res?.reason === 'unknown-id') {
      // The daemon holds no copy: nothing can type it after a restart.
      entry.persisted = 'no';
      return true;
    }
    this.deps.log(`[delivery] could not mark stored task ${JSON.stringify(entry.taskId)} for pane ${JSON.stringify(entry.ptyId)} as being typed${res ? ` (${res.reason})` : ''}; tried again later`);
    return false;
  }

  /** How many deliveries wait, per pane and task. */
  counts(): HeldDeliveryCount[] {
    const by = new Map<string, HeldDeliveryCount>();
    for (const e of this.entries) {
      const key = `${e.ptyId}\u0000${e.taskId}`;
      const c = by.get(key);
      if (c) c.count++;
      else by.set(key, { ptyId: e.ptyId, taskId: e.taskId, count: 1 });
    }
    return [...by.values()];
  }

  /**
   * Read the daemon's copies (on each daemon connect). The first read since
   * this app started takes back each copy whose pane still runs the same
   * agent process and that no paste had started on; every other copy is
   * removed, never typed. A later read (a reconnect) takes nothing back: a
   * copy this app no longer keeps is removed, and an entry the daemon no
   * longer keeps (it was started again) is dropped.
   */
  restoreFromDaemon(): Promise<void> {
    if (!this.deps.held) return Promise.resolve();
    this.restoring ??= this.restoreOnce().finally(() => { this.restoring = null; });
    return this.restoring;
  }

  private async restoreOnce(): Promise<void> {
    const held = this.deps.held;
    if (!held) return;
    for (const id of [...this.owedRemoves]) {
      // eslint-disable-next-line no-await-in-loop -- one at a time, before the list
      await held.remove(id).then(() => { this.owedRemoves.delete(id); }, () => undefined);
    }
    const known = new Set(this.entries.filter((e) => e.persisted === 'yes' && e.id).map((e) => e.id));
    const listed: HeldDeliveryListEntry[] = [];
    try {
      let cursor: number | undefined;
      do {
        // eslint-disable-next-line no-await-in-loop -- pages in order
        const page = await held.list(cursor);
        if (!page || page.ok !== true || !Array.isArray(page.entries)) return;
        listed.push(...page.entries);
        cursor = typeof page.next === 'number' && page.next > (cursor ?? 0) ? page.next : undefined;
      } while (cursor !== undefined);
    } catch (err) {
      this.deps.log(`[delivery] could not read the daemon's held deliveries (${err instanceof Error ? err.message : String(err)})`);
      // The first read after a start is what brings held deliveries back: it
      // is tried again a few times rather than waiting for a reconnect.
      if (!this.restored && this.restoreFailures < RESTORE_RETRY_MS.length) {
        const wait = RESTORE_RETRY_MS[this.restoreFailures++];
        (this.deps.setOnce ?? defaultOnce)(() => { if (!this.restored) void this.restoreFromDaemon(); }, wait);
      }
      return;
    }
    const first = !this.restored;
    this.restored = true;
    const listedIds = new Set(listed.map((l) => l.id));
    for (const e of this.entries.filter((x) => x.id && known.has(x.id) && !listedIds.has(x.id))) this.drop(e, 'no longer kept by the daemon');
    const now = this.now();
    let taken = 0;
    for (const l of listed) {
      if (this.entries.some((e) => e.id === l.id)) continue;
      const what = `held task ${JSON.stringify(l.taskId)} for pane ${JSON.stringify(l.ptyId)}`;
      const why = !first
        ? 'this app no longer keeps it'
        : this.entries.some((e) => e.taskId === l.taskId && e.ptyId === l.ptyId && e.text === l.text)
          ? 'the same text is already stored again'
        : l.attemptedAt !== undefined
          ? 'it was being typed when the app stopped and was never confirmed'
          : l.identity !== 'same'
            ? `the pane's agent is not the one it was held for (${l.identity})`
            : now - l.storedAt >= PENDING_DELIVERY_TTL_MS
              ? 'expired'
              : null;
      if (why) {
        this.removeCopy(l.id);
        this.deps.log(`[delivery] removed ${what}: ${why}; not typed`);
        continue;
      }
      const entry: PendingDelivery = {
        taskId: l.taskId,
        ptyId: l.ptyId,
        text: l.text,
        agent: l.agent,
        opts: { ...l.opts },
        agentName: l.agentName,
        incarnationId: l.incarnationId,
        sessionStartAt: l.sessionStartAt,
        storedAt: l.storedAt,
        reason: l.reason as GatedSubmitRefusal['reason'],
        id: l.id,
        persisted: 'yes',
        ...(l.pin ? { pin: { paneIds: [...l.pin.paneIds], ptyIds: [...l.pin.ptyIds] } } : {}),
      };
      this.entries.push(entry);
      this.arm(entry);
      taken++;
      this.deps.log(`[delivery] took back ${what} after an app restart; it is typed when the pane can take it`);
    }
    if (taken > 0) this.entries.sort((a, b) => a.storedAt - b.storedAt);
    this.deps.onChange?.();
  }

  /** Is `entry` still kept (not typed, dropped or withdrawn)? */
  isKept(entry: PendingDelivery): boolean {
    return this.entries.includes(entry);
  }

  /** The oldest delivery stored for `taskId` on the pane, if any. */
  heldFor(ptyId: string, taskId: string): PendingDelivery | undefined {
    return this.entries.find((e) => e.ptyId === ptyId && e.taskId === taskId);
  }

  /** Drop every delivery stored for the pane: its agent ended. */
  dropPane(ptyId: string, reason: PendingDropReason): void {
    for (const e of this.entries.filter((x) => x.ptyId === ptyId)) this.drop(e, reason);
  }

  /** Drop every delivery stored for `taskId`. */
  withdraw(taskId: string): void {
    for (const e of this.entries.filter((x) => x.taskId === taskId)) this.drop(e, 'withdrawn');
  }

  /**
   * Try the pane's oldest stored delivery once, through the full gate. One
   * paste per pass: the next one waits for the next stop or sweep.
   */
  async retry(ptyId: string, trigger: PendingRetryTrigger = 'call'): Promise<void> {
    if (this.busy.has(ptyId)) {
      if (trigger === '+5s') this.earlyWaiting.add(ptyId);
      return;
    }
    this.busy.add(ptyId);
    let tried: PendingDelivery | undefined;
    try {
      this.expire();
      const entry = this.entries.find((e) => e.ptyId === ptyId);
      if (!entry) return;
      tried = entry;
      const state = await this.deps.taskState(entry).catch(() => null);
      if (state === 'pane gone') {
        entry.goneSince ??= this.now();
        if (this.now() - entry.goneSince >= PENDING_TASK_ROW_GRACE_MS) this.dropPane(ptyId, 'pane gone');
        return;
      }
      delete entry.goneSince;
      if (state === 'ended' || (state === 'missing' && this.now() - entry.storedAt >= PENDING_TASK_ROW_GRACE_MS)) {
        this.drop(entry, 'task ended');
        return;
      }
      if (state !== 'open') return;
      if (this.deps.held && (!(await this.markAttempt(entry)) || !this.entries.includes(entry))) return;
      const result = await this.deps.submit(entry).catch((err: unknown): GatedSubmitResult => ({
        ok: false,
        reason: 'write_failed',
        detail: `delivery: ${err instanceof Error ? err.message : String(err)}`,
      }));
      // Dropped while the write ran: that is the newer state. What the
      // write did is still logged: text may have reached the pane.
      if (!this.entries.includes(entry)) {
        if (result.ok || result.pasted) {
          const what = result.ok ? 'typed' : `pasted but not submitted (${result.reason})`;
          this.deps.log(`[delivery] stored task ${JSON.stringify(entry.taskId)} was ${what} into pane ${JSON.stringify(ptyId)} after it was dropped`);
        }
        return;
      }
      if (result.ok) {
        this.remove(entry);
        this.deps.log(`[delivery] typed stored task ${JSON.stringify(entry.taskId)} into pane ${JSON.stringify(ptyId)} (trigger: ${trigger})`);
      } else if (result.reason === 'agent_changed') {
        this.drop(entry, 'agent changed');
      } else if (result.pasted && !result.cleared) {
        // Its text sits in the pane's composer: typing it again would paste it twice.
        this.remove(entry);
        this.deps.log(`[delivery] stored task ${JSON.stringify(entry.taskId)} was pasted into pane ${JSON.stringify(ptyId)} but not submitted (${result.reason}); not typed again`);
      } else if (result.pasted || !(RETRYABLE.has(result.reason) || result.composerNotPlain === true)) {
        this.drop(entry, 'refused', result.reason);
      } else {
        entry.reason = result.reason;
        // The pane's conversation was already cleared: the next try types the text alone.
        if (result.freshContextApplied) {
          const rest = { ...entry.opts };
          delete rest.newTask;
          delete rest.keepContext;
          entry.opts = rest;
        }
        // Nothing was pasted: the daemon's copy may be tried again.
        if (this.deps.held && entry.id && entry.persisted !== 'no') {
          const id = entry.id;
          void this.deps.held.settle(id, entry.reason, entry.opts).catch(() => undefined);
        }
      }
    } finally {
      this.busy.delete(ptyId);
      if (this.earlyWaiting.delete(ptyId) && tried && !this.entries.includes(tried)) void this.retry(ptyId, '+5s');
    }
  }

  /** Try each pane with a stored delivery once. */
  async sweep(): Promise<void> {
    this.expire();
    const panes = [...new Set(this.entries.map((e) => e.ptyId))];
    await Promise.all(panes.map((ptyId) => this.retry(ptyId, 'sweep')));
  }

  private expire(): void {
    const now = this.now();
    for (const e of [...this.entries]) {
      if (now - e.storedAt >= PENDING_DELIVERY_TTL_MS) this.drop(e, 'expired');
    }
  }

  private drop(entry: PendingDelivery, reason: PendingDropReason, refusal?: string): void {
    this.remove(entry);
    const why = refusal ? `${reason} (${refusal})` : reason;
    this.deps.log(`[delivery] dropped stored task ${JSON.stringify(entry.taskId)} for pane ${JSON.stringify(entry.ptyId)}: ${why}; the task stays readable with a2a_task_query`);
  }

  private remove(entry: PendingDelivery): void {
    if (!this.entries.includes(entry)) return;
    this.entries = this.entries.filter((e) => e !== entry);
    // Its daemon copy goes too, once any put for it has answered.
    if (this.deps.held && entry.id) {
      const id = entry.id;
      void (entry.persisting ?? Promise.resolve()).then(() => {
        if (entry.persisted !== undefined && entry.persisted !== 'no') this.removeCopy(id);
      });
    }
    this.deps.onChange?.();
    if (this.entries.length === 0 && this.timer) {
      this.timer.cancel();
      this.timer = null;
    }
  }
}

/** The daemon's record of `entry`. */
function recordOf(entry: PendingDelivery, id: string): HeldDeliveryRecord {
  return {
    id,
    taskId: entry.taskId,
    ptyId: entry.ptyId,
    text: entry.text,
    agent: entry.agent,
    opts: {
      ...(entry.opts.newTask ? { newTask: true } : {}),
      ...(entry.opts.keepContext ? { keepContext: entry.opts.keepContext } : {}),
      ...(entry.opts.taskId ? { taskId: entry.opts.taskId } : {}),
      ...(entry.opts.pane ? { pane: entry.opts.pane } : {}),
      ...(entry.opts.senderTaskIds ? { senderTaskIds: entry.opts.senderTaskIds } : {}),
    },
    agentName: entry.agentName,
    incarnationId: entry.incarnationId,
    sessionStartAt: entry.sessionStartAt,
    storedAt: entry.storedAt,
    reason: entry.reason,
  };
}
