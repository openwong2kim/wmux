// Local A2A deliveries main held for a busy pane (main/pipe/handlers/
// pendingDeliveries.ts), kept in the daemon too so an app restart does not
// lose them.
//
// Main keeps each held delivery in memory and asks the daemon to keep a copy
// (`A2A_HELD_RPC.put`). The daemon stamps the copy with the pane's agent as it
// sees it: its own run, the agent's pid and that process's start. Main never
// supplies that stamp. When the app starts again, main lists the copies and
// takes back only those whose identity reads `same`: the same daemon run, the
// same pane session and the same agent process. Anything else is removed, so
// a daemon restart, a reboot or an agent started again drops them (fail
// closed).
//
// Never typed twice: main marks a copy `attempt` before each paste. A copy
// listed with `attemptedAt` was being typed when the app stopped; it is
// removed unconfirmed and never typed again. A refusal that wrote nothing
// clears the mark (`settle`); a typed, dropped or half-pasted one is removed.

import { A2A_REMOTE_BODY_MAX } from './a2aRemote';
import type { GatedSubmitOptions } from './ptyMessageDelivery';

/** How long a stored delivery waits before it is dropped. */
export const PENDING_DELIVERY_TTL_MS = 24 * 60 * 60 * 1000;
/** Stored deliveries per task and pane. */
export const PENDING_PER_TASK_CAP = 4;
/** Stored deliveries per pane. */
export const PENDING_PER_PANE_CAP = 8;
/** Stored deliveries in all. */
export const PENDING_TOTAL_CAP = 64;
/** The longest text kept, in UTF-16 units: the remote A2A body cap. A local
 *  delivery is usually a one-line nudge; anything longer is not kept. */
export const PENDING_TEXT_MAX = A2A_REMOTE_BODY_MAX;
/** How often stored deliveries are retried while any are kept. */
export const PENDING_SWEEP_MS = 60_000;
/** One early try per stored delivery, this long after it was stored: by then
 *  the send that stored it has returned (a new task's row exists) and an
 *  agent still being attributed has usually been named. */
export const PENDING_FIRST_RETRY_MS = 5_000;
/** A task the daemon does not list yet may still be being written (a new
 *  task's row lands after its delivery), and a pane may read as ownerless
 *  while the window reloads: either counts only after this long. */
export const PENDING_TASK_ROW_GRACE_MS = 60_000;

/** The longest `a2a.held.list` page, in characters of its JSON: half the
 *  daemon control line (DAEMON_CONTROL_LINE_MAX_CHARS). */
export const HELD_LIST_PAGE_MAX_CHARS = 512 * 1024;
/** How long main waits for one `a2a.held.*` call. */
export const HELD_RPC_TIMEOUT_MS = 1_000;

export const A2A_HELD_RPC = Object.freeze({
  /** `HeldDeliveryRecord & { attemptedAt? }` → `HeldDeliveryPutResult`: keep a copy (an upsert by `id`, re-stamped each time; a paste mark is never cleared by it). */
  put: 'a2a.held.put',
  /** `{ id }` → `HeldDeliveryMarkResult`: a paste of it starts now. When the
   *  pane no longer runs the stamped agent (identity not `same`, `unknown`
   *  included) the copy is removed and `{ ok: false, reason: 'agent-changed' }`
   *  answered: nothing may be pasted and the copy cannot be tried again. */
  attempt: 'a2a.held.attempt',
  /** `{ id, reason, opts? }` → `HeldDeliveryMarkResult`: refused with nothing pasted; it may be tried again. */
  settle: 'a2a.held.settle',
  /** `{ id } | { taskId }` → `{ ok: true, removed }`. */
  remove: 'a2a.held.remove',
  /** `{ cursor? }` → `HeldDeliveryListResult`, paged under HELD_LIST_PAGE_MAX_CHARS; `next` is the last listed copy's seq. */
  list: 'a2a.held.list',
} as const);

/** The gate options a held delivery is retried with (the part of
 *  GatedSubmitOptions pendingDeliveries keeps). */
export type HeldDeliveryOpts = Pick<GatedSubmitOptions, 'newTask' | 'keepContext' | 'taskId' | 'pane' | 'senderTaskIds'>;

/** What main keeps of one held delivery. */
export interface HeldDeliveryRecord {
  id: string;
  /** The daemon task the text belongs to. */
  taskId: string;
  ptyId: string;
  text: string;
  agent: string | null;
  opts: HeldDeliveryOpts;
  /** The pane's agent at the refusal, as main read it. */
  agentName: string;
  incarnationId: string;
  sessionStartAt: number | null;
  storedAt: number;
  /** The pane's last refusal of it. */
  reason: string;
  /** The task's sender pane (`metadata.from.paneId`), read from the task row
   *  once it was there: the pane that shows the "Waiting for" chip. */
  fromPaneId?: string;
  /** The task's sender tab (`metadata.from.surfaceId`), when the row names it. */
  fromSurfaceId?: string;
  /** The receiver's display name (`metadata.to.displayName`), from the task row. */
  toName?: string;
}

/** The longest `toName` kept. */
export const HELD_NAME_MAX = 128;

export type HeldDeliveryPutResult =
  /** `evicted`: the ids of copies the daemon gave up for this one's room
   *  (the cap rule); main keeps those in memory only. */
  | { ok: true; evicted?: string[] }
  | {
      ok: false;
      /** `identity-unknown`: the daemon cannot stamp the pane's agent (no
       *  known pid or process start, or the pane session is not the one
       *  named). */
      reason: 'identity-unknown' | 'cap' | 'too-large' | 'task-ended' | 'unavailable' | 'bad-request' | 'not-allowed';
      error?: string;
    };

export type HeldDeliveryMarkResult =
  | { ok: true }
  /** `agent-changed` (attempt only): the pane no longer runs the stamped
   *  agent; the copy was removed and nothing may be pasted. */
  | { ok: false; reason: 'unknown-id' | 'agent-changed' | 'unavailable' | 'bad-request' | 'not-allowed'; error?: string };

/**
 * A listed copy's pane agent now, against its stamp: `same` only when the pane
 * session is live with the stamped incarnation, the daemon run is the one that
 * stamped it and the agent process (pid and start) is the stamped one.
 * `gone`: the pane session is gone. `unknown`: the agent cannot be read now.
 */
export type HeldDeliveryIdentity = 'same' | 'changed' | 'gone' | 'unknown';

export interface HeldDeliveryListEntry extends HeldDeliveryRecord {
  /** Set while a paste of it may have started (see `attempt`). */
  attemptedAt?: number;
  identity: HeldDeliveryIdentity;
  /** The panes the task row pins (`metadata.to` and `metadata.from`), when
   *  both sides pin one: a copy taken back is typed only into one of them. */
  pin?: { paneIds: string[]; ptyIds: string[] };
}

export interface HeldDeliveryListResult {
  ok: true;
  entries: HeldDeliveryListEntry[];
  /** The cursor of the next page, when there is one. */
  next?: number;
}

/** One pane's held count for one task, as the renderer's chip reads it. */
export interface HeldDeliveryCount {
  ptyId: string;
  /** '' for a notice of wmux's own left in the pane's input box: it belongs to no stored message. */
  taskId: string;
  count: number;
  /** One of them sits in the pane's input box, not submitted: an Enter there sends it. */
  inBox?: true;
  /** The task's sender pane, when known: it shows the "Waiting for" chip. */
  fromPaneId?: string;
  /** The sender tab in that pane, when known: only it shows the chip. */
  fromSurfaceId?: string;
  /** The receiver's display name, when known. */
  toName?: string;
}
