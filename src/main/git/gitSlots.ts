// How many git processes main has running at once. What nobody pressed for
// (change counts beside panes, the look at every workspace, files two
// worktrees both change, a work gate's reads) takes turns; git that someone
// asked for never waits, and while it runs less of the other starts.
//
// Nothing can wait in a circle: a slot is held for git processes alone, never
// while waiting for a lock or for another slot, and git that is asked for has
// no queue, so a hook that calls back into wmux from inside a commit is
// answered. One background read always goes on, however much else runs.
import { AsyncLocalStorage } from 'node:async_hooks';
import { availableParallelism } from 'node:os';

/** Background git starts while fewer than this many run, asked-for ones counted. */
export const GIT_SLOTS = Math.min(4, Math.max(2, Math.floor(availableParallelism() / 2)));
/**
 * A slot is given back after this long even if its git has not come back.
 * Longer than any read's own timeout; a git that a dead drive keeps from
 * ending would otherwise hold it for good.
 */
export const SLOT_MAX_MS = 90_000;

interface Slot { held: boolean }

export class GitSlots {
  private asked = 0;
  private background = 0;
  private readonly waiting: Array<() => void> = [];
  private readonly current = new AsyncLocalStorage<Slot>();

  constructor(private readonly slots: number = GIT_SLOTS, private readonly slotMaxMs: number = SLOT_MAX_MS) {}

  /** Git that someone waits for, or that changes something: starts at once. */
  async runAsked<T>(work: () => Promise<T>): Promise<T> {
    // Part of a run that is counted already.
    if (this.current.getStore()?.held) return work();
    const slot: Slot = { held: true };
    this.asked++;
    try {
      return await this.current.run(slot, work);
    } finally {
      slot.held = false;
      this.asked--;
      this.startWaiting();
    }
  }

  /** Git that nobody pressed for: starts in turn. `work` may run several, one after the other. */
  async runBackground<T>(work: () => Promise<T>): Promise<T> {
    if (this.current.getStore()?.held) return work();
    if (this.waiting.length > 0 || !this.mayStart()) await new Promise<void>((resolve) => this.waiting.push(resolve));
    else this.background++;
    const slot: Slot = { held: true };
    const giveBack = (): void => {
      if (!slot.held) return;
      slot.held = false;
      this.background--;
      this.startWaiting();
    };
    const timer = setTimeout(giveBack, this.slotMaxMs);
    timer.unref?.();
    try {
      return await this.current.run(slot, work);
    } finally {
      clearTimeout(timer);
      giveBack();
    }
  }

  private mayStart(): boolean {
    return this.background === 0 || this.asked + this.background < this.slots;
  }

  /** The slot is taken here, before the waiting read goes on, so no other can take it in between. */
  private startWaiting(): void {
    while (this.waiting.length > 0 && this.mayStart()) {
      this.background++;
      this.waiting.shift()?.();
    }
  }
}

/** The one limit of this process. */
export const gitSlots = new GitSlots();
