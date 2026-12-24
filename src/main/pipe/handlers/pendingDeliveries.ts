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
//
// An entry can also be "in the box" (`inBox`): its paste was not submitted and
// sits in the agent's input box. It is never typed on top of itself. It is
// typed again only once the daemon names that very paste as erased, and is
// dropped when the text left the box any other way (a person's key, a turn,
// the agent's exit). wmux erases it only for something else that waits for the
// pane, never on a timer. An app restart drops it: its daemon copy keeps the
// paste mark.

import { randomUUID } from 'node:crypto';
import type { GatedSubmitOptions, GatedSubmitRefusal, GatedSubmitResult } from '../../../shared/ptyMessageDelivery';
import {
  HELD_NAME_MAX,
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
  type HeldDeliveryOpts,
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
  /** How many of its pastes were taken back (PENDING_TAKEN_BACK_MAX); counted in memory, so an app restart counts anew. */
  takenBack?: number;
  /** Its paste sits in the agent's input box: that paste's id. */
  inBox?: string;
  /** Another message on its task was sent while it sat there: it is typed again without waiting for more. */
  wanted?: boolean;
  /** When the pane first read as gone, while that lasts. */
  goneSince?: number;
  /** Its id in the daemon's copy; set when it is stored. */
  id?: string;
  /** Whether the daemon keeps a copy: `unknown` after a put that did not
   *  answer (it may have one). Absent while the first put runs. */
  persisted?: 'yes' | 'no' | 'unknown';
  /** Its daemon calls (puts, settles), chained so they land in order; the
   *  last one queued. */
  persisting?: Promise<void>;
  /** While a paste of it may be running: when its mark was taken. A put
   *  meanwhile carries it, so a copy made then is marked too. */
  pasting?: number;
  /** A settle that did not land: sent again on the next daemon connect. */
  settleOwed?: boolean;
  /** The task's sender pane and receiver name, from its row (the held
   *  chips); `factsRead` once the row answered. */
  fromPaneId?: string;
  fromSurfaceId?: string;
  toName?: string;
  factsRead?: boolean;
  /** Taken back after an app restart: the panes its task pins, which it is
   *  typed into only. */
  pin?: { paneIds: string[]; ptyIds: string[] };
}

/** The daemon's copy of the stored deliveries (input.rpc wires it). `put`
 *  resolves `{ ok: false }` when the daemon cannot keep it (not connected, an
 *  older daemon, no stamp for the pane's agent) and throws when the answer is
 *  unknown (a timeout). */
export interface PendingDeliveryDaemon {
  put: (rec: HeldDeliveryRecord, attemptedAt?: number) => Promise<HeldDeliveryPutResult>;
  attempt: (id: string) => Promise<HeldDeliveryMarkResult>;
  settle: (id: string, reason: string, opts: HeldDeliveryOpts) => Promise<HeldDeliveryMarkResult>;
  remove: (id: string) => Promise<void>;
  list: (cursor?: number) => Promise<HeldDeliveryListResult>;
}

/** What started a retry, named in the log line of a delivery it typed. */
export type PendingRetryTrigger = 'naming' | '+5s' | 'stop' | 'sweep' | 'queued' | 'call';

export type PendingDropReason = 'cap' | 'expired' | 'task ended' | 'pane gone' | 'agent changed' | 'refused' | 'withdrawn' | 'left the input box' | 'no longer kept by the daemon';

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

/** How often one message is pasted and taken back before it is given up: a pane that refuses every Enter is not pasted into all day. */
export const PENDING_TAKEN_BACK_MAX = 5;

/** Refusals that end a delivery although its paste was taken back whole: about a person, the agent or the delivery itself. */
export const TAKEN_BACK_FINAL: ReadonlySet<GatedSubmitRefusal['reason']> = new Set<GatedSubmitRefusal['reason']>(['user_typing', 'agent_changed', 'guard_refused']);

/** The daemon proved this refused paste gone and never submitted: it may be typed again. */
export function takenBackToRetry(result: GatedSubmitRefusal): boolean {
  return result.takenBack === true && !TAKEN_BACK_FINAL.has(result.reason);
}

/**
 * A paste left in the input box: still there; proven erased by wmux, so typing it again cannot deliver it twice; or
 * gone another way (it may have been submitted, or a person removed it).
 */
export type PasteFate = 'in the box' | 'erased' | 'gone';

/** A paste's fate from the daemon's agent state; `gone` too from a daemon that knows no paste ids. */
export function pasteFateOf(ids: { held?: string; erased: string[] } | undefined, pasteId: string): PasteFate {
  return ids?.erased.includes(pasteId) ? 'erased' : ids?.held === pasteId ? 'in the box' : 'gone';
}

export interface PendingDeliveryDeps {
  /** The full delivery gate and write; it refuses as `agent_changed` when
   *  the pane's agent is not the one the entry was stored for. */
  submit: (entry: PendingDelivery) => Promise<GatedSubmitResult>;
  /** What became of the paste of an entry in the box; null when that cannot be read. */
  boxFate?: (entry: PendingDelivery) => Promise<PasteFate | null>;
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
  /** The task row's sender pane and receiver name; null while the row
   *  cannot be read (a new task's row lands after its delivery). */
  taskFacts?: (entry: PendingDelivery) => Promise<{ fromPaneId?: string; fromSurfaceId?: string; toName?: string } | null>;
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
  /** A restore was asked for while one ran: it runs again after. */
  private restoreAgain = false;
  /** Every id this app made or took back: a listed copy with one of these is
   *  never taken back (its entry was typed, dropped or withdrawn here). */
  private readonly localIds = new Set<string>();
  /** Failed first reads so far: each is tried again, a little later, a few times. */
  private restoreFailures = 0;
  /** The first restore was started and has not settled (read, or given up). */
  private firstRestorePending = false;
  private readonly restoreWaiters: Array<() => void> = [];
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
      // Its paste is in the box of the agent it was typed for: only that agent gets it again.
      if (prior.inBox) {
        prior.wanted = true;
        return true;
      }
      prior.agentName = entry.agentName;
      prior.incarnationId = entry.incarnationId;
      prior.sessionStartAt = entry.sessionStartAt;
      // Stored again after its fresh-context step ran: the step is not run again.
      if (!entry.opts.newTask && prior.opts.newTask) prior.opts = withoutFreshContext(prior.opts);
      this.persist(prior);
      return true;
    }
    const giveUp = this.room(entry);
    if (!giveUp) {
      this.deps.log(`[delivery] did not store task ${JSON.stringify(entry.taskId)} for pane ${JSON.stringify(entry.ptyId)}: as many messages wait as are kept`);
      return false;
    }
    for (const e of giveUp) this.drop(e, 'cap');
    entry.id ??= randomUUID();
    this.localIds.add(entry.id);
    this.entries.push(entry);
    this.deps.log(`[delivery] stored task ${JSON.stringify(entry.taskId)} for pane ${JSON.stringify(entry.ptyId)}; ${entry.inBox
      ? 'it is in the input box, and typed again only if wmux takes it back out'
      : 'it is typed when the pane can take it'}`);
    this.arm(entry);
    this.persist(entry);
    void this.fillFacts(entry);
    this.deps.onChange?.();
    return true;
  }

  /** Read the task row's sender pane and receiver name once, keep them with
   *  the daemon's copy and show them on the held chips. */
  private async fillFacts(entry: PendingDelivery): Promise<void> {
    if (entry.factsRead || !this.deps.taskFacts) return;
    const facts = await this.deps.taskFacts(entry).catch(() => null);
    if (!facts || entry.factsRead || !this.entries.includes(entry)) return;
    entry.factsRead = true;
    if (facts.fromPaneId) entry.fromPaneId = facts.fromPaneId;
    if (facts.fromSurfaceId) entry.fromSurfaceId = facts.fromSurfaceId;
    if (facts.toName) entry.toName = facts.toName;
    if (!entry.fromPaneId && !entry.toName) return;
    this.persist(entry);
    this.deps.onChange?.();
  }

  /** The entries `entry` takes the place of under the caps, or null when it
   *  does not fit: at each cap the storing task gives up its own oldest entry
   *  there; with none of its own, it is not kept (never another sender's). */
  private room(entry: Pick<PendingDelivery, 'taskId' | 'ptyId'>): Set<PendingDelivery> | null {
    const own = this.entries.filter((e) => e.taskId === entry.taskId);
    const ownOnPane = own.filter((e) => e.ptyId === entry.ptyId);
    const onPane = this.entries.filter((e) => e.ptyId === entry.ptyId);
    const giveUp = new Set<PendingDelivery>();
    const yieldOwn = (pool: PendingDelivery[], ownPool: PendingDelivery[], cap: number): boolean => {
      if (pool.filter((e) => !giveUp.has(e)).length < cap) return true;
      const oldest = ownPool.find((e) => !giveUp.has(e));
      if (!oldest) return false;
      giveUp.add(oldest);
      return true;
    };
    return yieldOwn(ownOnPane, ownOnPane, PENDING_PER_TASK_CAP) &&
      yieldOwn(onPane, ownOnPane, PENDING_PER_PANE_CAP) &&
      yieldOwn(this.entries, own, PENDING_TOTAL_CAP)
      ? giveUp
      : null;
  }

  /** Queue one daemon call for `entry`, after the ones already queued. */
  private chain(entry: PendingDelivery, call: () => Promise<void>): void {
    entry.persisting = (entry.persisting ?? Promise.resolve()).then(call);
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
    this.chain(entry, async () => {
      if (!this.entries.includes(entry)) return;
      let res: HeldDeliveryPutResult;
      try {
        // A paste of it may be running: the copy is marked as such.
        res = await held.put(recordOf(entry, id), entry.pasting);
      } catch (err) {
        // No answer: the daemon may keep it, so every paste is marked first.
        entry.persisted = 'unknown';
        this.deps.log(`[delivery] could not confirm the daemon keeps stored task ${JSON.stringify(entry.taskId)} for pane ${JSON.stringify(entry.ptyId)} (${err instanceof Error ? err.message : String(err)}); it is marked before each try`);
        return;
      }
      if (res.ok) {
        entry.persisted = 'yes';
        this.noteEvicted(res.evicted);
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

  /** The daemon gave up these copies for another's room (its cap rule):
   *  their entries stay, in memory only. */
  private noteEvicted(ids: readonly string[] | undefined): void {
    for (const e of this.entries.filter((x) => x.id && ids?.includes(x.id))) {
      e.persisted = 'no';
      this.deps.log(`[delivery] the daemon gave up its copy of stored task ${JSON.stringify(e.taskId)} for pane ${JSON.stringify(e.ptyId)}; kept in memory only: an app restart loses it`);
    }
  }

  private removeCopy(id: string): void {
    const held = this.deps.held;
    if (!held) return;
    held.remove(id).then(() => { this.owedRemoves.delete(id); }, (err: unknown) => {
      this.owedRemoves.add(id);
      this.deps.log(`[delivery] could not remove the daemon's copy ${JSON.stringify(id)} (${err instanceof Error ? err.message : String(err)}); removed on the next connect`);
    });
  }

  /** Tell the daemon the paste of `entry` wrote nothing: its copy may be
   *  tried again. One that does not land is sent again on the next connect. */
  private settleCopy(entry: PendingDelivery): void {
    const held = this.deps.held;
    if (!held || !entry.id) return;
    const id = entry.id;
    this.chain(entry, async () => {
      if (!this.entries.includes(entry) || entry.persisted === 'no' || entry.pasting !== undefined) return;
      const res = await held.settle(id, entry.reason, heldOptsOf(entry.opts)).catch((err: unknown) => ({ ok: false as const, reason: err instanceof Error ? err.message : String(err) }));
      entry.settleOwed = !res.ok && res.reason !== 'unknown-id';
      if (!res.ok) this.deps.log(`[delivery] could not clear the paste mark of stored task ${JSON.stringify(entry.taskId)} for pane ${JSON.stringify(entry.ptyId)} (${res.reason})${entry.settleOwed ? '; sent again on the next connect' : ''}`);
    });
  }

  /** Mark a paste of `entry` as starting, in the daemon's copy. `ok`: it may
   *  be pasted (`entry.pasting` is set until the outcome is known); `skip`:
   *  it could not be marked, so the pass is skipped and an app that stops
   *  mid-paste never types it again; `changed`: the daemon reads the pane's
   *  agent as another one and removed the copy. */
  private async markAttempt(entry: PendingDelivery): Promise<'ok' | 'skip' | 'changed'> {
    const held = this.deps.held;
    if (!held || !entry.id) return 'ok';
    entry.pasting = this.now();
    // Every daemon call queued for it lands first (a put queued while one ran among them).
    let last: Promise<void> | undefined;
    do {
      last = entry.persisting;
      await last;
    } while (entry.persisting !== last);
    if (entry.persisted === 'no') return 'ok';
    const res = await held.attempt(entry.id).catch(() => null);
    if (res?.ok) {
      entry.settleOwed = false;
      return 'ok';
    }
    if (res?.reason === 'unknown-id') {
      // The daemon holds no copy: a put from now on carries the paste mark.
      entry.persisted = 'no';
      return 'ok';
    }
    // The mark of a paste still in the box stays, whatever became of this one.
    if (!entry.inBox) delete entry.pasting;
    if (res?.reason === 'agent-changed') {
      entry.persisted = 'no';
      return 'changed';
    }
    // No answer: the daemon may have marked it. Nothing was pasted (submit
    // never ran), so the mark is cleared again, queued before any next mark.
    if (!res && !entry.inBox) {
      entry.settleOwed = true;
      this.settleCopy(entry);
    }
    this.deps.log(`[delivery] could not mark stored task ${JSON.stringify(entry.taskId)} for pane ${JSON.stringify(entry.ptyId)} as being typed${res ? ` (${res.reason})` : ''}; tried again later`);
    return 'skip';
  }

  /** The task of the pane's message that sits in its input box. */
  taskInBox(ptyId: string): string | undefined {
    return this.entries.find((e) => e.ptyId === ptyId && e.inBox)?.taskId;
  }

  /** How many deliveries wait, per pane and task. */
  counts(): HeldDeliveryCount[] {
    const by = new Map<string, HeldDeliveryCount>();
    for (const e of this.entries) {
      const key = `${e.ptyId}\u0000${e.taskId}`;
      const c = by.get(key) ?? { ptyId: e.ptyId, taskId: e.taskId, count: 0 };
      c.count++;
      if (!c.fromPaneId && e.fromPaneId) {
        c.fromPaneId = e.fromPaneId;
        if (e.fromSurfaceId) c.fromSurfaceId = e.fromSurfaceId;
      }
      if (!c.toName && e.toName) c.toName = e.toName;
      by.set(key, c);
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
    if (!this.restored && this.restoreFailures === 0) this.firstRestorePending = true;
    if (this.restoring) {
      // A connect while one runs: its read may predate that connect.
      this.restoreAgain = true;
      return this.restoring;
    }
    this.restoring = (async () => {
      do {
        this.restoreAgain = false;
        // eslint-disable-next-line no-await-in-loop -- one read at a time
        await this.restoreOnce();
      } while (this.restoreAgain);
    })().finally(() => { this.restoring = null; });
    return this.restoring;
  }

  private async restoreOnce(): Promise<void> {
    const held = this.deps.held;
    if (!held) return;
    for (const id of [...this.owedRemoves]) {
      // eslint-disable-next-line no-await-in-loop -- one at a time, before the list
      await held.remove(id).then(() => { this.owedRemoves.delete(id); }, () => undefined);
    }
    for (const e of this.entries.filter((x) => x.settleOwed)) this.settleCopy(e);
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
      } else if (!this.restored) {
        this.deps.log('[delivery] gave up reading the daemon\'s held deliveries; new ones are typed as they come');
        this.settleFirstRestore();
      }
      return;
    }
    const first = !this.restored;
    this.restored = true;
    const listedIds = new Set(listed.map((l) => l.id));
    for (const e of this.entries.filter((x) => x.id && known.has(x.id) && !listedIds.has(x.id))) this.drop(e, 'no longer kept by the daemon');
    const now = this.now();
    const candidates: PendingDelivery[] = [];
    for (const l of listed) {
      if (this.entries.some((e) => e.id === l.id)) continue;
      const what = `held task ${JSON.stringify(l.taskId)} for pane ${JSON.stringify(l.ptyId)}`;
      const why = !first || this.localIds.has(l.id)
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
        ...(l.fromPaneId ? { fromPaneId: l.fromPaneId } : {}),
        ...(l.fromSurfaceId ? { fromSurfaceId: l.fromSurfaceId } : {}),
        ...(l.toName ? { toName: l.toName } : {}),
        ...(l.fromPaneId ? { factsRead: true } : {}),
      };
      candidates.push(entry);
    }
    // Saved and live entries are reconciled oldest first under the caps, as
    // store() would have kept them: a task gives up its own oldest.
    const before = this.entries;
    const merged = [...before, ...candidates].sort((a, b) => a.storedAt - b.storedAt);
    this.entries = [];
    for (const e of merged) {
      const giveUp = this.room(e);
      if (!giveUp) {
        if (candidates.includes(e)) {
          this.removeCopy(e.id as string);
          this.deps.log(`[delivery] removed held task ${JSON.stringify(e.taskId)} for pane ${JSON.stringify(e.ptyId)}: as many messages wait as are kept; not typed`);
        } else {
          this.letGo(e, 'cap');
        }
        continue;
      }
      for (const g of giveUp) {
        this.entries = this.entries.filter((x) => x !== g);
        if (candidates.includes(g)) {
          this.removeCopy(g.id as string);
          this.deps.log(`[delivery] removed held task ${JSON.stringify(g.taskId)} for pane ${JSON.stringify(g.ptyId)}: as many messages wait as are kept; not typed`);
        } else {
          this.letGo(g, 'cap');
        }
      }
      this.entries.push(e);
    }
    for (const entry of candidates.filter((c) => this.entries.includes(c))) {
      this.localIds.add(entry.id as string);
      this.arm(entry);
      this.deps.log(`[delivery] took back held task ${JSON.stringify(entry.taskId)} for pane ${JSON.stringify(entry.ptyId)} after an app restart; it is typed when the pane can take it`);
    }
    if (this.entries.length === 0 && this.timer) {
      this.timer.cancel();
      this.timer = null;
    } else if (this.entries.length > 0) {
      this.timer ??= (this.deps.setTimer ?? defaultTimer)(() => void this.sweep(), PENDING_SWEEP_MS);
    }
    this.settleFirstRestore();
    this.deps.onChange?.();
  }

  private settleFirstRestore(): void {
    this.firstRestorePending = false;
    for (const w of this.restoreWaiters.splice(0)) w();
  }

  /**
   * True once no first restore is pending (none started, it read the
   * daemon's copies, or it gave up), waiting at most `ms` for it. While one
   * is pending an older held message of a task may not be known yet, so a
   * new one for that task must not be typed ahead of it.
   */
  get restorePending(): boolean {
    return this.firstRestorePending;
  }

  async restoreSettled(ms: number): Promise<boolean> {
    if (!this.firstRestorePending) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      new Promise<void>((r) => { this.restoreWaiters.push(r); }),
      new Promise<void>((r) => { timer = setTimeout(r, ms); }),
    ]);
    clearTimeout(timer);
    return !this.firstRestorePending;
  }

  /** A live entry the reconciliation left out: dropped, with its daemon copy. */
  private letGo(entry: PendingDelivery, reason: PendingDropReason): void {
    this.entries.push(entry);
    this.drop(entry, reason);
  }


  /** Is `entry` still kept (not typed, dropped or withdrawn)? */
  isKept(entry: PendingDelivery): boolean {
    return this.entries.includes(entry);
  }

  /** Would `entry` still be typed again after one more paste taken back? */
  mayTypeAgain(entry: PendingDelivery): boolean {
    return this.isKept(entry) && (entry.takenBack ?? 0) + 1 < PENDING_TAKEN_BACK_MAX;
  }

  /** Would store() take this text now? */
  hasRoom(ptyId: string, taskId: string, text: string): boolean {
    return this.entries.some((e) => e.taskId === taskId && e.ptyId === ptyId && e.text === text) || this.room({ ptyId, taskId }) !== null;
  }

  /** The oldest delivery stored for `taskId` on the pane that waits to be typed, if any; not one in the box. */
  heldFor(ptyId: string, taskId: string): PendingDelivery | undefined {
    return this.entries.find((e) => e.ptyId === ptyId && e.taskId === taskId && !e.inBox);
  }

  /** Drop every delivery stored for the pane: its agent ended. */
  dropPane(ptyId: string, reason: PendingDropReason): void {
    for (const e of this.entries.filter((x) => x.ptyId === ptyId)) this.drop(e, reason);
  }

  /** Drop every delivery stored for `taskId`. */
  withdraw(taskId: string): void {
    for (const e of this.entries.filter((x) => x.taskId === taskId)) this.drop(e, 'withdrawn');
  }

  /** The paste of an entry in the box was erased: it waits to be typed like any other. Its paste mark is the caller's. */
  erased(entry: PendingDelivery): void {
    delete entry.inBox;
    delete entry.wanted;
    this.deps.log(`[delivery] stored task ${JSON.stringify(entry.taskId)}: its text was taken back out of the input box of pane ${JSON.stringify(entry.ptyId)}; it is typed again`);
  }

  /** The task's message in the pane's input box, if any. */
  inBoxFor(ptyId: string, taskId: string): PendingDelivery | undefined {
    return this.entries.find((e) => e.ptyId === ptyId && e.taskId === taskId && e.inBox);
  }

  /** `missing` counts as ended only once the row had time to be written. */
  private taskOver(entry: PendingDelivery, state: PendingTaskState): boolean {
    return state === 'ended' || (state === 'missing' && this.now() - entry.storedAt >= PENDING_TASK_ROW_GRACE_MS);
  }

  /** Reads what became of the paste of an entry in the box: `gone` drops the entry, `erased` leaves it waiting like any other. */
  private async settleBox(entry: PendingDelivery): Promise<PasteFate | null> {
    const pasteId = entry.inBox;
    const fate = (await this.deps.boxFate?.(entry).catch(() => null)) ?? null;
    if (!this.entries.includes(entry) || entry.inBox !== pasteId) return null;
    if (fate === 'gone') this.drop(entry, 'left the input box');
    if (fate === 'erased') {
      this.erased(entry);
      delete entry.pasting;
      this.settleCopy(entry);
    }
    return fate;
  }

  /**
   * A new message on the task of `entry`, which sits in the box, has the pane: does it wait for `entry` to be typed
   * first? Not when that one's text is gone or its task ended (it is dropped), nor while its task cannot be read (it
   * is kept, and may be typed after the new one): a task's last message is never lost behind one that is not typed.
   */
  async goesFirst(entry: PendingDelivery): Promise<boolean> {
    const state = await this.deps.taskState(entry).catch(() => null);
    if (this.entries.includes(entry) && this.taskOver(entry, state)) this.drop(entry, 'task ended');
    if (this.entries.includes(entry) && entry.inBox) await this.settleBox(entry);
    return this.entries.includes(entry) && state === 'open';
  }

  /**
   * The pane's oldest entry, with every entry in the box settled first. `type`: it may be typed now. One still in the
   * box is, which erases it first, only while something else waits for the pane.
   */
  private async due(ptyId: string): Promise<{ entry: PendingDelivery; type: boolean } | undefined> {
    for (const e of this.entries.filter((x) => x.ptyId === ptyId && x.inBox)) {
      // eslint-disable-next-line no-await-in-loop -- a few at most, one short read each
      await this.settleBox(e);
    }
    const entry = this.entries.find((e) => e.ptyId === ptyId);
    if (!entry) return undefined;
    if (!entry.inBox || entry.wanted) return { entry, type: true };
    for (const e of this.entries.filter((x) => x !== entry && x.ptyId === ptyId && !x.inBox)) {
      // eslint-disable-next-line no-await-in-loop -- stops at the first one that waits
      const state = await this.deps.taskState(e).catch(() => null);
      if (state === 'open') return { entry, type: true };
      if (this.taskOver(e, state)) this.drop(e, 'task ended');
    }
    return { entry, type: false };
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
      const oldest = this.entries.find((e) => e.ptyId === ptyId);
      const next = this.entries.some((e) => e.ptyId === ptyId && e.inBox) ? await this.due(ptyId) : oldest && { entry: oldest, type: true };
      if (!next) return;
      const { entry } = next;
      tried = entry;
      const state = await this.deps.taskState(entry).catch(() => null);
      if (state === 'pane gone') {
        entry.goneSince ??= this.now();
        if (this.now() - entry.goneSince >= PENDING_TASK_ROW_GRACE_MS) this.dropPane(ptyId, 'pane gone');
        return;
      }
      delete entry.goneSince;
      if (this.taskOver(entry, state)) {
        this.drop(entry, 'task ended');
        return;
      }
      if (state !== 'open') return;
      // The task row is there now: its sender pane, for the held chips.
      if (!entry.factsRead) void this.fillFacts(entry);
      if (!next.type) return;
      if (this.deps.held) {
        const marked = await this.markAttempt(entry);
        if (marked === 'changed') {
          this.drop(entry, 'agent changed');
          return;
        }
        if (marked === 'skip') return;
        if (!this.entries.includes(entry)) {
          delete entry.pasting;
          return;
        }
      }
      const result = await this.deps.submit(entry).catch((err: unknown): GatedSubmitResult => ({
        ok: false,
        reason: 'write_failed',
        detail: `delivery: ${err instanceof Error ? err.message : String(err)}`,
      }));
      const pasteWasMarked = entry.pasting !== undefined;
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
        entry.takenBack = (entry.takenBack ?? 0) + 1;
        if (entry.inBox && entry.takenBack < PENDING_TAKEN_BACK_MAX) {
          entry.reason = result.reason;
          // Pasted, so its fresh-context step is over.
          entry.opts = withoutFreshContext(entry.opts);
          this.deps.log(`[delivery] stored task ${JSON.stringify(entry.taskId)} was pasted into pane ${JSON.stringify(ptyId)} but not submitted (${result.reason}; ${entry.takenBack} of ${PENDING_TAKEN_BACK_MAX}); it stays in the input box and is typed again only if wmux takes it back out`);
          return;
        }
        this.remove(entry);
        this.deps.log(`[delivery] stored task ${JSON.stringify(entry.taskId)} was pasted into pane ${JSON.stringify(ptyId)} but not submitted (${result.reason}); not typed again`);
      } else if (takenBackToRetry(result) && (entry.takenBack ?? 0) + 1 >= PENDING_TAKEN_BACK_MAX) {
        this.drop(entry, 'refused', `${result.reason}, pasted and taken back ${PENDING_TAKEN_BACK_MAX} times`);
      } else if (!takenBackToRetry(result) && (result.pasted || !(RETRYABLE.has(result.reason) || result.composerNotPlain === true))) {
        this.drop(entry, 'refused', result.reason);
      } else if (entry.inBox) {
        // Nothing was typed, and its text is still in the box: so is its mark.
        entry.reason = result.reason;
      } else {
        entry.reason = result.reason;
        if (result.takenBack) {
          entry.takenBack = (entry.takenBack ?? 0) + 1;
          this.deps.log(`[delivery] stored task ${JSON.stringify(entry.taskId)} was pasted into pane ${JSON.stringify(ptyId)} and taken back (${result.reason}; ${entry.takenBack} of ${PENDING_TAKEN_BACK_MAX}); typed again later`);
        }
        // The pane's conversation was already cleared: the next try types the text alone.
        if (result.freshContextApplied) entry.opts = withoutFreshContext(entry.opts);
        // Nothing was pasted, or all of it is out again: the daemon's copy may be tried again.
        delete entry.pasting;
        if (pasteWasMarked) this.settleCopy(entry);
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

/** The options once the fresh-context step ran: it is not run again. */
function withoutFreshContext(opts: GatedSubmitOptions): GatedSubmitOptions {
  const rest = { ...opts };
  delete rest.newTask;
  delete rest.keepContext;
  return rest;
}

/** The gate options the daemon keeps, as it validates them. */
function heldOptsOf(opts: GatedSubmitOptions): HeldDeliveryOpts {
  return {
    ...(opts.newTask ? { newTask: true } : {}),
    ...(opts.keepContext ? { keepContext: opts.keepContext } : {}),
    ...(opts.taskId ? { taskId: opts.taskId } : {}),
    ...(opts.pane ? { pane: opts.pane } : {}),
    ...(opts.senderTaskIds ? { senderTaskIds: opts.senderTaskIds } : {}),
  };
}

/** The daemon's record of `entry`. */
function recordOf(entry: PendingDelivery, id: string): HeldDeliveryRecord {
  return {
    id,
    taskId: entry.taskId,
    ptyId: entry.ptyId,
    text: entry.text,
    agent: entry.agent,
    opts: heldOptsOf(entry.opts),
    agentName: entry.agentName,
    incarnationId: entry.incarnationId,
    sessionStartAt: entry.sessionStartAt,
    storedAt: entry.storedAt,
    reason: entry.reason,
    ...(entry.fromPaneId ? { fromPaneId: entry.fromPaneId } : {}),
    ...(entry.fromSurfaceId ? { fromSurfaceId: entry.fromSurfaceId } : {}),
    ...(entry.toName ? { toName: entry.toName.slice(0, HELD_NAME_MAX) } : {}),
  };
}
