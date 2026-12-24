/**
 * Whether a pane's input box still shows a text wmux pasted and did not submit, for the pane's held chip: it tells the
 * person that one Enter sends it. So it is said only while the box itself shows that whole text and an agent is there
 * to take it: not under a dialog, not once part of it is gone or something was added, not on a shell's line. The hold
 * (unsentPasteHold.ts) answers another question, whether wmux may type there, and ends with any key, a click included.
 *
 * It also knows what became of a paste main gave an id: one it saw whole in the box, and then the box empty, with no key
 * of wmux's own in between, was submitted or cleared by the person.
 *
 * A pane is read again only after its mark changed.
 */
import type { ShownPaste } from '../shared/deliveryPresence';
import { boxInput, frameShowsPaste, showsWholePaste, type DeliveryFrame, type PastedText } from './deliveryComposer';

export interface UnsentBoxWatchDeps {
  frame(sessionId: string): Promise<DeliveryFrame | null>;
  /** An Enter pressed in the pane now goes to an agent that submits it. */
  takesEnter(sessionId: string, shown: ShownPaste): Promise<boolean>;
  /** Changes whenever the pane printed something, or began or stopped taking keys; undefined: no session. */
  mark(sessionId: string): string | undefined;
  onChange(sessionId: string, inBox: boolean): void;
  now?: () => number;
  /** Runs `fn` every `ms` until cancelled. */
  every?: (fn: () => void, ms: number) => () => void;
}

interface Watched {
  shown: ShownPaste;
  /** Main's id for the paste, and the agent process it was pasted for, when known. */
  pasteId: string | undefined;
  pid: number | undefined;
  /** wmux began to erase it: an empty box then says nothing about the person. */
  touched: boolean;
  /** Since when a readable box has not shown the text, before it was first seen. */
  since: number;
  /** The pane's mark at the last read, and when that read is done again although the mark is the same. */
  readAt?: { mark: string; again: number };
  inBox: boolean;
  /** The text was seen in the box; until then an agent slow to draw it is given FIRST_SEEN_MS. */
  seen: boolean;
  /** Reads in a row that found the box empty. */
  empty: number;
}

export const WATCH_TICK_MS = 1_000;
export const FIRST_SEEN_MS = 60_000;
/** How soon a covered box, or an agent that does not take an Enter, is asked again. */
export const ASK_AGAIN_MS = 10_000;
/** One read taken while the agent redraws can miss the text. */
const EMPTY_READS = 2;

/** Ids of handled pastes kept per session, the latest. */
const HANDLED_MAX = 64;

const everyDefault = (fn: () => void, ms: number): (() => void) => {
  const timer = setInterval(fn, ms);
  timer.unref?.();
  return () => clearInterval(timer);
};

export class UnsentBoxWatch {
  private readonly panes = new Map<string, Watched>();
  private readonly handledIds = new Map<string, Array<{ pasteId: string; pid: number | undefined }>>();
  private stop: (() => void) | null = null;
  private reading = false;
  private readonly now: () => number;

  constructor(private readonly deps: UnsentBoxWatchDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** A paste was left in the pane's box. */
  start(sessionId: string, shown: ShownPaste, pasteId?: string, pid?: number): void {
    const inBox = this.panes.get(sessionId)?.inBox === true;
    this.panes.set(sessionId, { shown, pasteId, pid, touched: false, since: this.now(), inBox, seen: false, empty: 0 });
    this.stop ??= (this.deps.every ?? everyDefault)(() => { void this.tick(); }, WATCH_TICK_MS);
  }

  inBox(sessionId: string): boolean {
    return this.panes.get(sessionId)?.inBox === true;
  }

  /** Main's pastes: the one seen in the box whose end is not known yet, and those the person submitted or cleared. */
  pasteIds(sessionId: string): { watched?: string; handled: string[] } {
    const watched = this.panes.get(sessionId);
    return { ...(watched?.seen && watched.pasteId ? { watched: watched.pasteId } : {}), handled: (this.handledIds.get(sessionId) ?? []).map((h) => h.pasteId) };
  }

  /** wmux is about to erase the text, whole or in part. */
  touch(sessionId: string): void {
    const watched = this.panes.get(sessionId);
    if (watched) watched.touched = true;
  }

  /** The tracker's edge: a death, or another process than the one pasted for, ends what is known of its pastes. */
  agentState(sessionId: string, alive: boolean, pid: number | undefined): void {
    const same = (then: number | undefined): boolean => alive && (then === undefined || pid === undefined || then === pid);
    const watched = this.panes.get(sessionId);
    if (watched && !same(watched.pid)) this.end(sessionId);
    const handled = this.handledIds.get(sessionId)?.filter((h) => same(h.pid));
    if (handled?.length) this.handledIds.set(sessionId, handled);
    else this.handledIds.delete(sessionId);
  }

  sessionEnded(sessionId: string): void {
    this.end(sessionId);
    this.handledIds.delete(sessionId);
  }

  /** The text was erased, or its end is known. */
  end(sessionId: string): void {
    const watched = this.panes.get(sessionId);
    if (!watched) return;
    this.panes.delete(sessionId);
    if (this.panes.size === 0) {
      this.stop?.();
      this.stop = null;
    }
    if (watched.inBox) this.deps.onChange(sessionId, false);
  }

  async tick(): Promise<void> {
    if (this.reading) return;
    this.reading = true;
    try {
      for (const [sessionId, watched] of [...this.panes]) {
        // eslint-disable-next-line no-await-in-loop -- one pane at a time, a few at most
        await this.look(sessionId, watched);
      }
    } finally {
      this.reading = false;
    }
  }

  private async look(sessionId: string, watched: Watched): Promise<void> {
    const mark = this.deps.mark(sessionId);
    if (mark === undefined || (!watched.seen && this.now() - watched.since > FIRST_SEEN_MS)) {
      if (this.panes.get(sessionId) === watched) this.end(sessionId);
      return;
    }
    if (watched.readAt?.mark === mark && this.now() < watched.readAt.again) return;
    const { shown } = watched;
    const pasted: PastedText = { probe: shown.shownProbe, lines: shown.shownLines, chars: shown.shownChars, ...(shown.shownText !== undefined ? { text: shown.shownText } : {}) };
    const frame = await this.deps.frame(sessionId).catch(() => null);
    const box = boxInput(frame);
    const whole = !!box?.text && frameShowsPaste(frame, pasted) && showsWholePaste(box.text, pasted);
    const inBox = whole && (await this.deps.takesEnter(sessionId, shown).catch(() => false));
    if (this.panes.get(sessionId) !== watched) return;
    if (whole) watched.seen = true;
    // A dialog over the box: nothing is known about the text, however long it stays.
    if (!box) watched.since = this.now();
    watched.empty = box?.text === '' ? watched.empty + 1 : 0;
    if (watched.seen && watched.empty >= EMPTY_READS) {
      if (watched.pasteId && !watched.touched) {
        this.handledIds.set(sessionId, [...(this.handledIds.get(sessionId) ?? []), { pasteId: watched.pasteId, pid: watched.pid }].slice(-HANDLED_MAX));
      }
      this.end(sessionId);
      return;
    }
    // The same mark needs no second read, except to be sure the box is empty, or for a box or an agent not ready yet.
    // Something else in the box (the person's own words added to it) may still be taken out again: it is watched on.
    const again = watched.empty > 0 ? 0 : !box || (whole && !inBox) ? this.now() + ASK_AGAIN_MS : Infinity;
    watched.readAt = { mark, again };
    if (inBox === watched.inBox) return;
    watched.inBox = inBox;
    this.deps.onChange(sessionId, inBox);
  }
}
