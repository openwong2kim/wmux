// Input lanes: who may send input when (docs/computer-use-design.md, Input
// lanes). Pure: no helper, no clock of its own.
//
//   - ForegroundLease: real (foreground) input moves the user's pointer and
//     front window, so one agent at a time holds it, for INPUT_LOCK_IDLE_MS
//     after its last foreground input. Another agent gets input_busy at once;
//     the lease never waits.
//   - PidLanes: every input action on one app runs in arrival order, one at
//     a time per target pid; different pids never wait on each other. A stop
//     ends every queued waiter with `aborted`.
//   - foregroundCertain: the actions main knows need real input up front
//     (sent with `foreground: 'allow'` under the lease), per helper OS: the
//     Windows helper's Core Background.ActionRefusal, or the action-only rows
//     of the macOS helper's foregroundReason. Anything else is sent with
//     `foreground: 'refuse'` and upgraded only when the helper answers
//     needs_foreground.
//
// Lock order is always pid slot, then lease: an action with a target pid
// takes its slot first, foreground or not, and only then the lease. An
// action with no target pid (openApp) takes the lease only. The lease never
// waits, so no cycle can form.

import { ComputerError } from '../../shared/computer/errors';
import type { ComputerControlAction, HelperHello, Modifier, MouseButton, ScrollDirection } from '../../shared/computer/protocol';

export const INPUT_LOCK_IDLE_MS = 15_000;

/** What one `take` returns, handed back to `touch`: the agent and the lease epoch it was taken in. */
export interface LeaseTicket {
  readonly agentKey: string;
  readonly epoch: number;
}

/**
 * One agent's hold on real input. It is busy from `take` until the matching
 * `touch` (the real-input request settled), however long that request waits
 * in the helper's queue behind other agents' requests; a busy lease never
 * expires. The idle time counts only from the last `touch`.
 */
export class ForegroundLease {
  private holder: { agentKey: string; label: string; lastUsedAt: number; busy: number } | null = null;
  /** Bumped by every `clear`: a request taken before a stop cannot touch a lease taken after it. */
  private epoch = 0;

  constructor(private readonly idleMs = INPUT_LOCK_IDLE_MS) {}

  private held(now: number): boolean {
    return this.holder !== null && (this.holder.busy > 0 || now - this.holder.lastUsedAt <= this.idleMs);
  }

  /**
   * Takes the lease for `agent` for one real-input request; input_busy when
   * another agent holds it (busy, or idle for no more than idleMs). Every
   * successful take must be followed by one `touch` once that request settles.
   */
  take(agent: { key: string; label: string }, now: number): LeaseTicket {
    if (this.holder && this.holder.agentKey !== agent.key && this.held(now)) {
      // The label, never the key: the key carries pane ids.
      throw new ComputerError('input_busy', `${this.holder.label} is using the desktop`);
    }
    const own = this.holder?.agentKey === agent.key ? this.holder : null;
    this.holder = { agentKey: agent.key, label: agent.label, lastUsedAt: own?.lastUsedAt ?? -Infinity, busy: (own?.busy ?? 0) + 1 };
    return { agentKey: agent.key, epoch: this.epoch };
  }

  /**
   * The request `ticket` was taken for settled: the idle time starts now. A
   * no-op once a stop cleared the lease it was taken in, even when the same
   * agent has taken the lease again since. `sentNothing`: the request ended
   * with no input sent, so it starts no idle time for the others to wait out.
   */
  touch(ticket: LeaseTicket, now: number, sentNothing = false): void {
    if (!this.holder || ticket.epoch !== this.epoch || this.holder.agentKey !== ticket.agentKey) return;
    this.holder.busy = Math.max(0, this.holder.busy - 1);
    if (!sentNothing) this.holder.lastUsedAt = now;
  }

  /** The label of the agent holding it now, or null. */
  label(now: number): string | null {
    return this.holder && this.held(now) ? this.holder.label : null;
  }

  /** The key of the agent holding it now, or null. Internal: keys carry pane ids. */
  holderKey(now: number): string | null {
    return this.holder && this.held(now) ? this.holder.agentKey : null;
  }

  clear(): void {
    this.holder = null;
    this.epoch += 1;
  }
}

/** Gives a pid slot back; calling it more than once is harmless. */
export type ReleaseSlot = () => void;

/**
 * One FIFO chain per target pid. `acquire` resolves when every earlier
 * holder of that pid has released; it waits outside the slot, so a waiter
 * holds nothing. `abortWaiting` (the stop key) rejects every waiter that has
 * not got its slot yet with `aborted`; the chain stays in order behind it.
 */
export class PidLanes {
  private readonly tails = new Map<number, Promise<void>>();
  /**
   * The abort hooks of the waiters that have not got their slot yet. A
   * waiter leaves the set as soon as it is granted or aborted, so nothing of
   * a finished action stays reachable from here.
   */
  private readonly waiting = new Set<() => void>();

  acquire(pid: number): Promise<ReleaseSlot> {
    const prev = this.tails.get(pid) ?? Promise.resolve();
    let open!: () => void;
    const mine = new Promise<void>((resolve) => { open = resolve; });
    const tail = prev.then(() => mine);
    this.tails.set(pid, tail);
    void tail.then(() => {
      if (this.tails.get(pid) === tail) this.tails.delete(pid);
    });
    let released = false;
    const release: ReleaseSlot = () => {
      if (released) return;
      released = true;
      open();
    };
    return new Promise<ReleaseSlot>((resolve, reject) => {
      let settled = false;
      const abort = () => {
        if (settled) return;
        settled = true;
        this.waiting.delete(abort);
        reject(new ComputerError('aborted', 'computer use was stopped by the user'));
      };
      this.waiting.add(abort);
      void prev.then(() => {
        // Stopped while waiting: pass the slot straight on.
        if (settled) return release();
        settled = true;
        this.waiting.delete(abort);
        resolve(release);
      });
    });
  }

  /** The stop key: every waiter still queued ends `aborted`. */
  abortWaiting(): void {
    const all = [...this.waiting];
    this.waiting.clear();
    for (const abort of all) abort();
  }

  /** Waiters that have not got their slot yet (for tests and status). */
  waitingCount(): number {
    return this.waiting.size;
  }

  /** Pids with a holder or a waiter (for tests and status). */
  busyPids(): number[] {
    return [...this.tails.keys()];
  }
}

/**
 * Text a single focus check cannot cover: any control character other than
 * one trailing newline (`\n`, `\r\n` or `\r`). A Tab moves focus, so the rest
 * would land where no check was made; the helper sends such text as real
 * input, which re-checks focus before every chunk. Mirrors Core
 * Background.MovesFocus.
 */
export function textMovesFocus(text: string): boolean {
  let body = text;
  if (body.endsWith('\r\n')) body = body.slice(0, -2);
  else if (body.endsWith('\n') || body.endsWith('\r')) body = body.slice(0, -1);
  for (const ch of body) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

export interface LaneRequest {
  action: ComputerControlAction;
  button?: MouseButton;
  clickCount?: number;
  modifiers?: Modifier[];
  text?: string;
  direction?: ScrollDirection;
  /** The user never lends the front, or the agent asked for background input: the helper may send Ctrl and Shift chords there. */
  background?: boolean;
}

/**
 * Whether an action certainly needs real input on a helper of `os`, so it is
 * sent with `foreground: 'allow'` under the foreground lease.
 *
 * win32, row for row the Windows helper's Core `Background.ActionRefusal`
 * (native/computer-use-windows/src/Core/Background.cs):
 *   - scroll: left or right only. The vertical wheel is posted to an Edit or
 *     RichEdit control (`background`: also to a toolkit window), and the helper answers needs_foreground for any
 *     other window;
 *   - click: the middle button, any modifiers, a right click with more than
 *     one click. A right click and a double or triple left click are posted
 *     to a Chromium or Electron window (`background`: also a toolkit window), and the helper answers
 *     needs_foreground for any other window;
 *   - hotkey: only with modifiers (one without is a plain key there). With
 *     `background`, Ctrl and Shift go to the helper first: it sends them to
 *     the windows that was measured with, and answers needs_foreground for
 *     any other;
 *   - type: text that can move focus (Core `Background.MovesFocus`);
 *   - pressKey, setValue: never. setValue is a UIA call, which brings a
 *     covered window to the front, so the helper answers needs_foreground
 *     for it (and for an index click's ladder) when the target is not in
 *     front, and the upgrade takes the lease (#2978).
 * openApp has no row there (it is not a posted action).
 *
 * darwin, the rows of the macOS helper's `foregroundReason` that depend on
 * the action alone (native/computer-use-macos): a click with a button other
 * than left or more than two clicks. Every other row depends on the target
 * (an Electron scroll, a Command chord to a Chromium app, a window off
 * screen), so the helper answers needs_foreground for those itself.
 *
 * openApp, on both: launching and raising an app is always real input.
 */
export function foregroundCertain(req: LaneRequest, os: HelperHello['os']): boolean {
  if (req.action === 'openApp') return true;
  if (os === 'darwin') {
    return req.action === 'click' && ((req.button ?? 'left') !== 'left' || (req.clickCount ?? 1) > 2);
  }
  switch (req.action) {
    case 'scroll':
      return req.direction === 'left' || req.direction === 'right';
    case 'click': {
      const button = req.button ?? 'left';
      if (button === 'middle' || (req.modifiers?.length ?? 0) > 0) return true;
      return button === 'right' && (req.clickCount ?? 1) > 1;
    }
    case 'hotkey':
      return (req.modifiers ?? []).some((m) => !req.background || (m !== 'ctrl' && m !== 'shift'));
    case 'type':
      return typeof req.text === 'string' && textMovesFocus(req.text);
    default:
      return false;
  }
}
