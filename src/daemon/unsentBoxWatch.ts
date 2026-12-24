/**
 * Whether a pane's input box still shows a text wmux pasted and did not submit, for the pane's held chip: it tells the
 * person that one Enter sends it. So it is said only while the box itself shows that whole text and an agent is there
 * to take it: not under a dialog, not once part of it is gone or something was added, not on a shell's line. The hold
 * (unsentPasteHold.ts) answers another question, whether wmux may type there, and ends with any key, a click included.
 *
 * A pane is read again only after it printed something.
 */
import type { DeliveryPresence, ShownPaste } from '../shared/deliveryPresence';
import { boxInput, frameShowsPaste, showsWholePaste, type DeliveryFrame, type PastedText } from './deliveryComposer';

export interface UnsentBoxWatchDeps {
  frame(sessionId: string): Promise<DeliveryFrame | null>;
  presence(sessionId: string, shown: ShownPaste): Promise<DeliveryPresence>;
  /** Bytes the pane has printed; undefined: no session. */
  printed(sessionId: string): number | undefined;
  onChange(sessionId: string, inBox: boolean): void;
  now?: () => number;
  /** Runs `fn` every `ms` until cancelled. */
  every?: (fn: () => void, ms: number) => () => void;
}

interface Watched {
  shown: ShownPaste;
  since: number;
  /** The pane's output at the last read that needs no second one. */
  readAt?: number;
  inBox: boolean;
  /** The text was seen in the box; until then an agent slow to draw it is given FIRST_SEEN_MS. */
  seen: boolean;
  /** Reads in a row that found another text, or none, in the box. */
  missing: number;
}

export const WATCH_TICK_MS = 1_000;
export const FIRST_SEEN_MS = 60_000;
/** One read taken while the agent redraws can miss the text. */
const MISSING_READS = 2;

const everyDefault = (fn: () => void, ms: number): (() => void) => {
  const timer = setInterval(fn, ms);
  timer.unref?.();
  return () => clearInterval(timer);
};

export class UnsentBoxWatch {
  private readonly panes = new Map<string, Watched>();
  private stop: (() => void) | null = null;
  private reading = false;
  private readonly now: () => number;

  constructor(private readonly deps: UnsentBoxWatchDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** A paste was left in the pane's box. */
  start(sessionId: string, shown: ShownPaste): void {
    const inBox = this.panes.get(sessionId)?.inBox === true;
    this.panes.set(sessionId, { shown, since: this.now(), inBox, seen: false, missing: 0 });
    this.stop ??= (this.deps.every ?? everyDefault)(() => { void this.tick(); }, WATCH_TICK_MS);
  }

  inBox(sessionId: string): boolean {
    return this.panes.get(sessionId)?.inBox === true;
  }

  /** The agent or the session ended, or the text was erased. */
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
    const printed = this.deps.printed(sessionId);
    if (printed === undefined || (!watched.seen && this.now() - watched.since > FIRST_SEEN_MS)) {
      if (this.panes.get(sessionId) === watched) this.end(sessionId);
      return;
    }
    if (printed === watched.readAt) return;
    const { shown } = watched;
    const pasted: PastedText = { probe: shown.shownProbe, lines: shown.shownLines, chars: shown.shownChars, ...(shown.shownText !== undefined ? { text: shown.shownText } : {}) };
    const frame = await this.deps.frame(sessionId).catch(() => null);
    const box = boxInput(frame);
    const whole = !!box?.text && frameShowsPaste(frame, pasted) && showsWholePaste(box.text, pasted);
    const presence = whole ? await this.deps.presence(sessionId, shown).catch(() => null) : null;
    if (this.panes.get(sessionId) !== watched) return;
    // An agent in the middle of a turn takes the Enter too: it queues the message.
    const inBox = !!presence && (presence.tier !== 'none' || presence.reason === 'agent-working');
    if (whole) watched.seen = true;
    // No box to read (a dialog over it): nothing is known about the text, so it is looked for again.
    watched.missing = box && !whole ? watched.missing + 1 : 0;
    if (watched.seen && watched.missing >= MISSING_READS) {
      this.end(sessionId);
      return;
    }
    // Read again without new output only to confirm that the text is gone, or an agent that could not be read.
    if (watched.missing === 0 && inBox === whole) watched.readAt = printed;
    if (inBox === watched.inBox) return;
    watched.inBox = inBox;
    this.deps.onChange(sessionId, inBox);
  }
}

