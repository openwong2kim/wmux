/**
 * #3393 — panes whose input box got a delivery's paste that was not submitted
 * (left there), recorded by whichever writer left it: the daemon's own writers
 * (scheduled prompts, automation runs, caller nudges, continues, the channel
 * wake worker, chat sends) and main's gated deliveries
 * (`daemon.session.unsentPasteV1`). While a pane is held, no writer types
 * there: a screen read alone cannot tell the paste is still in the box, as one
 * taken while the agent redraws can miss it.
 *
 * The pane is clear again once
 * - input reaches the pane after the record (its key count past the one
 *   taken right after the writer's last write: a person's key, or any other
 *   writer's). Every submit of the box is such input;
 * - the agent's process exits, or a launch edge names a different process
 *   than the one recorded (a new agent's composer is a new one);
 * - the session ends;
 * - a delivery that meets the hold takes the paste back (`free`), or finds the
 *   box empty after a turn started.
 * Neither a turn's start nor its end clears it alone: a background event starts
 * a turn, and a turn already running ends, with the paste still in the box.
 */

import { shownOf, type DeliveryCheck, type DeliveryPresence, type ShownPaste } from '../shared/deliveryPresence';
import type { UnsentBoxWatch } from './unsentBoxWatch';
import { boxInput, frameShowsPaste, isRestOfPaste, onPlainLine, showsWholePaste, type BoxInput, type DeliveryFrame, type PastedText } from './deliveryComposer';

/** What a writer asks of the holds: whether the pane is held, and to record a paste it left there. */
export interface UnsentPasteGate {
  held(sessionId: string): boolean;
  /** Right after each write the writer makes (the daemon counts it in the same tick). */
  wrote(sessionId: string): void;
  /** `text`: what it left, for the pane's chip only. */
  record(sessionId: string, writer: string, text?: string): void;
}

/** A chat send refused while the pane is held: how the person clears it. */
export const UNSENT_PASTE_CHAT_DETAIL =
  "the agent's input box still holds an earlier message wmux pasted and did not submit: press Enter on the waiting text, or clear the whole box (Ctrl+U clears one line at a time)";

export interface UnsentPasteRecord {
  /** When the paste was left. */
  at: number;
  /** The pane's key count right after the writer's last write. */
  keys: number;
  /** The agent process at the time, when the tracker knew it. */
  pid: number | undefined;
  /** Who left it, for the log. */
  writer: string;
  /**
   * What was left in the box, in memory only and never logged. Undefined: the writer did not say (a chat send, the
   * channel wake nudge, an older main), or part of it was erased already.
   */
  shown?: ShownPaste;
  /** The box may hold the only copy of the text (a prompt nobody sends again): `free` never erases it. */
  onlyCopy: boolean;
  /** Main's id for this one paste, when it keeps the message to type again. */
  pasteId?: string;
  /** Writers already told the pane is held, so each logs its refusal once. */
  refused: Set<string>;
}

export interface UnsentPasteHoldDeps {
  /** The pane's key count (DaemonPTYBridge.getKeyInputRevision); undefined: no session. */
  keyRevision(sessionId: string): number | undefined;
  /** When the pane's latest prompt-submit hook landed; undefined: none. */
  promptSubmittedAt(sessionId: string): number | undefined;
  /** The pane's attributed agent process; undefined: not known. */
  agentPid(sessionId: string): number | undefined;
  /** The pane's input box, to take a paste back from it. Absent: a held pane waits for one of the clears above. */
  box?: UnsentPasteBox;
  /** Follows the texts left in the boxes, for the panes' chips. */
  watch?: Pick<UnsentBoxWatch, 'start' | 'end' | 'touch' | 'agentState' | 'sessionEnded'>;
  now?: () => number;
  log?: (line: string) => void;
}

export interface UnsentPasteBox {
  /** The pane's visible grid now, or null when it cannot be read. */
  frame(sessionId: string): Promise<DeliveryFrame | null>;
  /** daemon.deliveryPresence for the pane at the given check. */
  presence(sessionId: string, check: DeliveryCheck): Promise<DeliveryPresence>;
  /** Ctrl+U into the pane, counted like any write; false: no session. */
  eraseLine(sessionId: string): boolean;
  /** No key reached the pane lately, wmux's own included: a daemon delivery is refused until then. */
  quiet?: (sessionId: string) => boolean;
  sleep?: (ms: number) => Promise<void>;
}

/** Between two reads of the box: waiting for the agent to draw an erase, or for a second read to agree with the first. */
const BOX_SETTLE_MS = 50;
/** Reads after one erase, waiting for the box to change. */
const BOX_READS = 8;
/** Between the two reads that must both find the box empty: one taken while the agent redraws can miss its text. */
const BOX_EMPTY_AGREE_MS = 200;
/** The longest wait for the pane to read quiet again after a take-back's own keys (INPUT_ECHO_QUIET_MS and a margin). */
export const BOX_QUIET_WAIT_MS = 4_000;
/** Erases per take-back at most. Claude Code's Ctrl+U deletes one visual row (#1699). */
const BOX_MAX_ERASES = 48;

/** Ids of pastes taken back that a session keeps for main to ask about: more than main's stored messages per pane times the pastes each may have. */
const TAKEN_BACK_IDS_MAX = 64;

/** The longest one take-back types for: main waits 10 s for its answer (DAEMON_RPC_TIMEOUT_MS). */
export const BOX_ERASE_BUDGET_MS = 5_000;

/** A take-back's end: the box is empty; some of the text is still there; or the text is on a plain line, not in an input box, and nothing was typed. */
export type TakeBackResult = 'gone' | 'left' | 'no-box';

/**
 * How long after a hold's start a turn start still reads as one that began before it. HookIngest stamps a
 * UserPromptSubmit when the hook arrives, which trails the Enter that started the turn, so a submit made just before
 * a delivery's paste can land just after the hold was recorded and must not clear it.
 */
export const TURN_HOOK_LAG_MS = 300;

const pastedOf = (shown: ShownPaste): PastedText =>
  ({ probe: shown.shownProbe, lines: shown.shownLines, chars: shown.shownChars, ...(shown.shownText !== undefined ? { text: shown.shownText } : {}) });

export class UnsentPasteHolds {
  private readonly records = new Map<string, UnsentPasteRecord>();
  /** The pane's key count and time right after the lock holder's latest write: what a record is taken from. */
  private readonly lastWrite = new Map<string, { at: number; keys: number }>();
  /** The lock token main's latest take-back of its own paste ran under, per session. */
  private readonly takenUnder = new Map<string, string>();
  /** The pastes proven erased from the box, by main's ids, oldest first, with the agent process each was pasted for. */
  private readonly erased = new Map<string, Array<{ pasteId: string; pid: number | undefined }>>();
  private readonly now: () => number;
  private readonly log: (line: string) => void;

  constructor(private readonly deps: UnsentPasteHoldDeps) {
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? (() => undefined);
  }

  /**
   * A write by the pane's lock holder: the key count and time right after it, read in the tick the daemon counted it.
   * A record taken later starts from here, so a key or a submitted prompt between that write and the record clears it.
   */
  wrote(sessionId: string): void {
    const keys = this.deps.keyRevision(sessionId);
    if (keys !== undefined) this.lastWrite.set(sessionId, { at: this.now(), keys });
  }

  /**
   * A paste left unsent in the pane, as of the writer's last write (`wrote`), or now when none was noted. False: no
   * session.
   */
  record(sessionId: string, writer: string, shown?: ShownPaste, onlyCopy = false, pasteId?: string): boolean {
    if (!this.note(sessionId, writer, shown, onlyCopy, pasteId)) return false;
    if (shown) this.deps.watch?.start(sessionId, shown, pasteId, this.deps.agentPid(sessionId));
    return true;
  }

  private note(sessionId: string, writer: string, shown?: ShownPaste, onlyCopy = false, pasteId?: string): boolean {
    const now = this.deps.keyRevision(sessionId);
    const last = this.lastWrite.get(sessionId);
    this.lastWrite.delete(sessionId);
    if (now === undefined) return false;
    const { at, keys } = last ?? { at: this.now(), keys: now };
    this.records.set(sessionId, { at, keys, pid: this.deps.agentPid(sessionId), writer, refused: new Set(), onlyCopy, ...(shown ? { shown } : {}), ...(pasteId ? { pasteId } : {}) });
    this.log(`[unsent-paste] session=${sessionId} held: ${writer} left a paste unsubmitted`);
    return true;
  }

  /** Whether the pane still holds a paste left unsent; a record that is clear now is dropped. */
  held(sessionId: string): boolean {
    const record = this.records.get(sessionId);
    if (!record) return false;
    const why = this.clearedBy(sessionId, record);
    if (!why) return true;
    this.drop(sessionId, why);
    return false;
  }

  /** As `held`, for `writer`'s delivery: its first refusal while this record stands is logged (busy, reason unsent-paste). */
  heldFor(sessionId: string, writer: string): boolean {
    if (!this.held(sessionId)) return false;
    const record = this.records.get(sessionId);
    if (record && !record.refused.has(writer)) {
      record.refused.add(writer);
      this.log(`[unsent-paste] session=${sessionId} ${writer}: busy (unsent-paste), left by ${record.writer}`);
    }
    return true;
  }

  /**
   * Main's report of a paste it left, under its lock `token`. A take-back that ran under the same token already
   * recorded the paste and knows what became of it (held, cleared by a key, or gone), also when its answer never
   * reached main: that stands, and nothing is recorded anew.
   */
  report(sessionId: string, writer: string, token: string, shown?: ShownPaste, onlyCopy = false, pasteId?: string): boolean {
    if (this.takenUnder.get(sessionId) === token || this.held(sessionId)) return true;
    return this.record(sessionId, writer, shown, onlyCopy, pasteId);
  }

  /**
   * What became of main's pastes, by their ids: the one the pane is held for, and those whose text was proven erased.
   * One in neither left the box another way (a key, a turn, the agent's exit), or its end is not known.
   */
  pasteIds(sessionId: string): { held?: string; erased: string[] } {
    const held = this.held(sessionId) ? this.records.get(sessionId)?.pasteId : undefined;
    return { ...(held ? { held } : {}), erased: (this.erased.get(sessionId) ?? []).map((e) => e.pasteId) };
  }

  /**
   * For a delivery that holds the pane's lock and meets the hold: true once the pane is clear. The paste is erased
   * only while no key came since the record, the agent is there in plain input mode, and the box shows exactly the
   * recorded text, which its sender keeps or repeats; anything else types nothing. An empty box clears the hold only after a turn started, and only
   * when two reads agree. Never submits: the text may be out of date.
   * `locked`: whether the caller still holds the pane; asked before every key.
   */
  async free(sessionId: string, locked: () => boolean = () => true): Promise<boolean> {
    if (!this.held(sessionId)) return true;
    const record = this.records.get(sessionId);
    const box = this.deps.box;
    if (!record || !box) return false;
    const same = (): boolean => this.held(sessionId) && this.records.get(sessionId) === record;
    const shown = await this.readBox(sessionId);
    if (!same() || shown === null) return false;
    if (shown.text === '') {
      const turnAt = this.deps.promptSubmittedAt(sessionId);
      if (turnAt === undefined || turnAt <= record.at + TURN_HOOK_LAG_MS) return false;
      await this.pause(BOX_EMPTY_AGREE_MS);
      const again = await this.readBox(sessionId);
      if (!same() || again?.text !== '') return false;
      this.drop(sessionId, 'a turn started and the box is empty');
      return true;
    }
    if (record.shown === undefined || record.onlyCopy) return false;
    const presence = await box.presence(sessionId, { phase: 'enter', ...record.shown }).catch(() => null);
    if (!same() || !presence || presence.tier === 'none' || presence.pasteShown !== true) return false;
    if ((await this.erase(sessionId, record, locked)) !== 'gone') return false;
    this.noteErased(sessionId, record);
    this.drop(sessionId, `its text was taken back (left by ${record.writer})`);
    return true;
  }

  /** `free` for a daemon writer, whose delivery wants a quiet pane: a take-back's own keys are waited out. */
  async freeAndSettle(sessionId: string): Promise<boolean> {
    if (!this.held(sessionId)) return true;
    const keys = this.deps.keyRevision(sessionId);
    if (!(await this.free(sessionId))) return false;
    const until = this.now() + BOX_QUIET_WAIT_MS;
    while (this.deps.keyRevision(sessionId) !== keys && this.deps.box?.quiet?.(sessionId) === false && this.now() < until) await this.pause(100);
    return true;
  }

  /**
   * The paste a delivery just left in the box, which its own check found there: erased now. `gone`: nothing is held.
   * `left`: the pane is held. `no-box`: the text still shows, but on a line that is no input box (a shell took over);
   * nothing was typed or recorded. A screen that cannot be read, or shows something else by now, is `left`.
   */
  async takeBack(sessionId: string, writer: string, shown: ShownPaste, opts: { onlyCopy?: boolean; locked?: () => boolean; token?: string; pasteId?: string } = {}): Promise<TakeBackResult> {
    if (!this.deps.box) return 'no-box';
    const frame = await this.deps.box.frame(sessionId).catch(() => null);
    if (onPlainLine(frame, pastedOf(shown))) return 'no-box';
    this.note(sessionId, writer, shown, opts.onlyCopy, opts.pasteId);
    if (opts.token) this.takenUnder.set(sessionId, opts.token);
    const record = this.records.get(sessionId);
    if (!record || record.shown === undefined || (await this.erase(sessionId, record, opts.locked ?? (() => true))) !== 'gone') {
      // What is left of a text wmux began to erase is not the person's doing.
      this.deps.watch?.start(sessionId, shown, record?.shown ? opts.pasteId : undefined, record?.pid);
      return 'left';
    }
    this.noteErased(sessionId, record);
    this.drop(sessionId, 'its text was taken back');
    return 'gone';
  }

  /**
   * Erases the recorded text row by row, reading the box after each Ctrl+U: `gone` only when the box is proven empty.
   * Any other key in between, an unreadable box, or a rest that is not this text's stops it. The record follows
   * wmux's own keys, so they do not read as input that cleared the box; once one was typed `shown` is forgotten,
   * as the box no longer shows it whole.
   */
  private async erase(sessionId: string, record: UnsentPasteRecord, locked: () => boolean): Promise<'gone' | 'left'> {
    const box = this.deps.box;
    const shown = record.shown;
    if (!box || shown === undefined) return 'left';
    const pasted = pastedOf(shown);
    const mine = (): boolean => this.records.get(sessionId) === record && this.deps.keyRevision(sessionId) === record.keys;
    const frame = await box.frame(sessionId).catch(() => null);
    const first = boxInput(frame);
    if (!first?.text || !frameShowsPaste(frame, pasted) || !showsWholePaste(first.text, pasted)) return 'left';
    const until = this.now() + BOX_ERASE_BUDGET_MS;
    let before = first.drawn;
    let stalled = 0;
    for (let key = 0; key < BOX_MAX_ERASES && stalled < 2 && this.now() < until; key++) {
      // In one tick with the write: a key typed since the last read stops it.
      if (!mine() || !locked()) return 'left';
      record.shown = undefined;
      this.deps.watch?.touch(sessionId);
      try {
        if (!box.eraseLine(sessionId)) {
          if (key === 0) record.shown = shown;
          return 'left';
        }
      } finally {
        record.keys = this.deps.keyRevision(sessionId) ?? record.keys;
      }
      let left: BoxInput | null = null;
      for (let read = 0; read < BOX_READS; read++) {
        await this.pause(BOX_SETTLE_MS);
        left = await this.readBox(sessionId);
        // A frame read while the agent draws may be unreadable or torn: the next one decides.
        if (left && left.drawn !== before && isRestOfPaste(left.text, first.text, pasted)) break;
      }
      if (!mine() || left === null) return 'left';
      if (left.text === '' && !left.drawn.includes('\n')) {
        await this.pause(BOX_SETTLE_MS);
        return (await this.readBox(sessionId))?.text === '' && mine() ? 'gone' : 'left';
      }
      if (!isRestOfPaste(left.text, first.text, pasted)) return 'left';
      stalled = left.drawn === before ? stalled + 1 : 0;
      before = left.drawn;
    }
    return 'left';
  }

  private async readBox(sessionId: string): Promise<BoxInput | null> {
    return boxInput((await this.deps.box?.frame(sessionId).catch(() => null)) ?? null);
  }

  private pause(ms: number): Promise<void> {
    return this.deps.box?.sleep?.(ms) ?? new Promise((resolve) => { setTimeout(resolve, ms); });
  }

  /**
   * A key the pane's lock holder typed into a picker drawn over the input box: the remote answer of a headless
   * worker's question (a2aRemote/headlessAnswer.ts). Claude Code hides the box while a picker is up and the key goes
   * to the picker, so a paste queued in the box before the picker opened is still there when it closes. The record
   * moves past that one key rather than reading it as input that cleared the box. A record another key has already
   * cleared (its count is behind by more than this key) is left alone, so that key still clears it.
   */
  passedOver(sessionId: string, revisionAfter: number, writer: string): void {
    const record = this.records.get(sessionId);
    if (!record || record.keys !== revisionAfter - 1) return;
    record.keys = revisionAfter;
    this.log(`[unsent-paste] session=${sessionId} kept: ${writer} went to a dialog over the box, not into it`);
  }

  /** The tracker's edge for the pane: a death, or a launch whose process differs from the recorded one, clears it. */
  agentState(sessionId: string, alive: boolean): void {
    const pid = alive ? this.deps.agentPid(sessionId) : undefined;
    // An erased message is typed again only for the process it was pasted for.
    const erased = alive ? this.erased.get(sessionId)?.filter((e) => e.pid === undefined || pid === undefined || e.pid === pid) : undefined;
    if (erased?.length) this.erased.set(sessionId, erased);
    else this.erased.delete(sessionId);
    this.deps.watch?.agentState(sessionId, alive, pid);
    const record = this.records.get(sessionId);
    if (!record) return;
    if (!alive) {
      this.drop(sessionId, 'its agent exited');
      return;
    }
    if (record.pid !== undefined && pid !== undefined && pid !== record.pid) this.drop(sessionId, 'a new agent process started');
  }

  /** The session ended. */
  sessionEnded(sessionId: string): void {
    this.lastWrite.delete(sessionId);
    this.takenUnder.delete(sessionId);
    this.erased.delete(sessionId);
    this.deps.watch?.sessionEnded(sessionId);
    this.drop(sessionId, 'the session ended');
  }

  private noteErased(sessionId: string, record: UnsentPasteRecord): void {
    this.deps.watch?.end(sessionId);
    if (!record.pasteId) return;
    this.erased.set(sessionId, [...(this.erased.get(sessionId) ?? []), { pasteId: record.pasteId, pid: record.pid }].slice(-TAKEN_BACK_IDS_MAX));
  }

  private clearedBy(sessionId: string, record: UnsentPasteRecord): string | null {
    const keys = this.deps.keyRevision(sessionId);
    if (keys === undefined) return 'the session ended';
    if (keys > record.keys) return 'input reached the pane';
    return null;
  }

  private drop(sessionId: string, why: string): void {
    if (this.records.delete(sessionId)) this.log(`[unsent-paste] session=${sessionId} clear: ${why}`);
  }
}

/** A writer's write edge: its paste, then its Enter (`queued`: the agent's composer queued it behind a turn). */
export type HeldWriteEdge = (stage: 'paste' | 'submit', queued?: boolean) => void;

export interface HeldDeliveryOptions<R extends string> {
  holds: UnsentPasteHolds | null;
  sessionId: string;
  /** Who writes, for the log and the busy reason. */
  writer: string;
  /** The text pasted: what the take-back's own-text check looks for. */
  text: string;
  /** Nobody keeps or repeats the text (a scheduled prompt): left in the box, no later delivery erases it. */
  onlyCopy?: boolean;
  /** The writer's delivery, reporting its write edges to `onWrite`. */
  deliver: (onWrite: HeldWriteEdge) => Promise<R>;
  /** The caller's write edges. Its paste is reported only once it is not taken back (see deliverUnderHold). */
  onWrite?: HeldWriteEdge;
  /** daemon.deliveryPresence for the pane at the given check. */
  presence: (check: DeliveryCheck) => Promise<DeliveryPresence>;
  /** Ctrl+U into the pane, counted like any write; false: no session. */
  eraseLine: () => boolean;
  log: (line: string) => void;
}

/**
 * A daemon writer's delivery under the pane's lock (the caller holds it): refused (busy, reason unsent-paste) while
 * the pane holds an earlier unsubmitted paste. A paste it leaves unsubmitted is taken back with Ctrl+U while the box
 * shows exactly its own text (the channel wake nudge's rule): then nothing of it is left, no hold is recorded, and the
 * answer is `busy` (reason taken-back), which every caller retries. Otherwise (someone typed, the box cannot be read)
 * nothing is erased and the pane is held. A delivery that throws after its paste is treated the same way: taken back,
 * it answers `busy` (the failure logged); held, the failure is rethrown. An erase that throws counts as not erased.
 *
 * The caller hears of the paste only once it stays: before the Enter, or when it is left in the box. A paste taken
 * back was never reported, so no caller takes it for text that may sit in the composer.
 *
 * A take-back turns the funnel's `error` (a check after the paste failed) into `busy`: the reason that error is
 * consumed rather than retried is a paste that may still be visible, and a take-back proved it gone. Each caller
 * bounds its `busy` retries (its own give-up window), so a check that keeps failing still ends.
 *
 * Two limits on that:
 * - Once the Enter edge was reported, the paste counts as submitted, even when the write then failed (its bytes may
 *   have reached the pane): nothing is taken back and no hold is recorded.
 * - A multi-line paste is not taken back right away: it is held, and the next delivery takes it back (`free`),
 *   unless the box has the only copy of it.
 */
export async function deliverUnderHold<R extends string>(opts: HeldDeliveryOptions<R>): Promise<R | 'busy'> {
  const { holds, sessionId, writer } = opts;
  if (holds?.held(sessionId) && !(await holds.freeAndSettle(sessionId))) {
    holds.heldFor(sessionId, writer);
    return 'busy';
  }
  let pasted = false;
  let submitted = false;
  let reported = false;
  const reportPaste = (): void => {
    if (pasted && !reported) {
      reported = true;
      opts.onWrite?.('paste');
    }
  };
  let result: R | undefined;
  let failure: { error: unknown } | undefined;
  try {
    result = await opts.deliver((stage, queued) => {
      if (stage === 'paste') {
        pasted = true;
        return;
      }
      submitted = true;
      reportPaste();
      opts.onWrite?.(stage, queued);
    });
  } catch (error) {
    failure = { error };
  }
  const takenBack = result !== 'sent' && pasted && !submitted ? await leftUnsent(opts) : false;
  if (takenBack) {
    // Its paste is gone, so a delivery that failed after it is retried like any other take-back.
    if (failure) opts.log(`[unsent-paste] session=${sessionId} ${writer}: its delivery failed after the paste was taken back; busy, retried (${String(failure.error)})`);
    return 'busy';
  }
  reportPaste();
  if (failure) throw failure.error;
  return result as R;
}

/** True when the paste was taken back; false when it is left in the box and the pane is held. */
async function leftUnsent<R extends string>(opts: HeldDeliveryOptions<R>): Promise<boolean> {
  const { holds, sessionId, writer } = opts;
  if (/[\r\n]/.test(opts.text)) {
    opts.log(`[unsent-paste] session=${sessionId} ${writer}: its paste was not submitted and has more than one line, which Ctrl+U does not clear; not erased, held`);
    holds?.record(sessionId, writer, shownOf(opts.text), opts.onlyCopy);
    return false;
  }
  const shown = await opts.presence({ phase: 'enter', ...shownOf(opts.text) }).catch(() => null);
  let erased = false;
  try {
    if (shown?.pasteShown === true) {
      const taken = (await holds?.takeBack(sessionId, writer, shownOf(opts.text), { onlyCopy: opts.onlyCopy })) ?? 'no-box';
      if (taken === 'left') {
        opts.log(`[unsent-paste] session=${sessionId} ${writer}: its paste was not submitted and could not be taken back whole; held`);
        return false;
      }
      // No input box to read (a shell took over): its line is cleared with one Ctrl+U.
      erased = taken === 'gone' || opts.eraseLine();
    }
  } catch {
    // The erase may not have landed: treated as not erased, so the pane is held.
  }
  if (erased) {
    opts.log(`[unsent-paste] session=${sessionId} ${writer}: its paste was not submitted and was taken back (Ctrl+U); not held; busy (taken-back), retried`);
    return true;
  }
  opts.log(`[unsent-paste] session=${sessionId} ${writer}: its paste was not submitted and the box does not show it as its own; not erased, held`);
  holds?.record(sessionId, writer, shownOf(opts.text), opts.onlyCopy);
  return false;
}
