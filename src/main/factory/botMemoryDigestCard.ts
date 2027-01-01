// ─── Bot memory digest — the card that asks the owner ──────────────────────
//
// What a night found (botMemoryDigest.ts `waiting`) is one card for every bot,
// in the 1:1 of the bot with the most lines. It is a main-written line that is
// open while the lines wait, so it counts under Needs you
// (shared/botsWork.ts), and its button opens the dialog with the lines
// (renderer/components/Bots/BotMemoryDigest.tsx). Main keeps the lines; the
// card says only how many.
//
// The owner's answer saves the ticked lines, each checked again as it stands
// now, and skips the rest. A line whose entry has changed is left out; one the
// store refuses (full, a key in the edited words) waits on, so nothing typed is
// lost. A skipped line is remembered by hash and not proposed again; a card
// nobody answered within a day counts as skipped; two in a row with nothing
// saved make a pause. A card is never taken away under an open dialog: it runs
// out only once nobody has looked at it for a while.

import type { BotProfile } from '../../shared/bot';
import type { MemorySaveResult, MemoryTarget } from '../../shared/botMemory';
import { MEMORY_DIGEST_LIMITS, type DigestAnswerRequest, type DigestAnswerResult, type DigestLineView, type DigestReadResult } from '../../shared/botMemoryDigest';
import type { WorkItemsFile } from '../../shared/botWorkItem';
import type { RoomCard } from '../../shared/room';
import { readMemoryView, saveDigestLine, shownEntry, type RecordSaved } from './botMemory';
import { entryHash, readDigestState, writeDigestState, type DigestCardRef, type DigestState, type WaitingLine } from './botMemoryDigest';

export interface DigestCardDeps {
  wmuxDir: () => string | null;
  now: () => number;
  bot: (botId: string) => BotProfile | null;
  /** The owner's message a line comes from, in its bot's 1:1. */
  words: (bot: BotProfile, cardId: string) => string | null;
  items: (botId: string) => WorkItemsFile | null;
  /** Post the open card in the bot's 1:1; its id, or null. */
  post: (bot: BotProfile, count: number) => string | null;
  close: (card: DigestCardRef) => void;
  /** Every card of this kind that is open in a room. */
  open: () => DigestCardRef[];
  /** Where the words of a replaced note come from goes with the new ones. */
  record: (botId: string) => RecordSaved;
  /** A line of `botId` was saved: what it took out, and what it put in. */
  saved: (botId: string, target: MemoryTarget, gone: string | undefined, text: string | undefined) => void;
}

type Waiting = NonNullable<DigestState['waiting']>;

/** The state once the waiting card is answered or over: its card closed by the
 *  caller, `skipped` lines remembered. Pure. */
function settled(state: DigestState, skipped: readonly WaitingLine[], saved: boolean, now: number): DigestState {
  const { waiting: _w, skips: _s, ...rest } = state;
  const skips = saved ? 0 : (state.skips ?? 0) + 1;
  const pause = skips >= MEMORY_DIGEST_LIMITS.SKIPS;
  return {
    ...rest,
    ...remembered(state, skipped, now),
    ...(pause ? { pausedUntil: now + MEMORY_DIGEST_LIMITS.PAUSE_MS } : skips > 0 ? { skips } : {}),
  };
}

function remembered(state: DigestState, skipped: readonly WaitingLine[], now: number): Pick<DigestState, 'skipped'> {
  const all = [...(state.skipped ?? []), ...skipped.map((l) => ({ h: l.h, at: now }))];
  return all.length > 0 ? { skipped: all } : {};
}

/** Drops first and adds last, so a full list has its room. */
const ORDER = { drop: 0, replace: 1, add: 2 } as const;

/** An open dialog reads the lines every few minutes (BotMemoryDigest.tsx): this
 *  long after the last read none is open any more. */
const LOOKED_AT_MS = 60 * 60_000;

export class DigestCard {
  private readAt = 0;
  /** What an answer left, when the file could not be written: the lists are
   *  changed already, so it stands and is written again. */
  private unsaved: DigestState | null = null;

  constructor(private readonly deps: DigestCardDeps) {}

  private waiting(dir: string): { state: DigestState; waiting: Waiting | null } {
    const state = this.unsaved ?? readDigestState(dir, this.deps.now());
    return { state, waiting: state.waiting ?? null };
  }

  private store(dir: string, next: DigestState): void {
    writeDigestState(dir, next);
    this.unsaved = null;
  }

  /** Before and after each night: a card that ran out goes, a new one is
   *  posted, and one that no longer asks anything is closed. */
  refresh(): void {
    const dir = this.deps.wmuxDir();
    if (!dir) return;
    if (this.unsaved) this.store(dir, this.unsaved);
    const now = this.deps.now();
    let { state, waiting } = this.waiting(dir);
    if (waiting && waiting.at <= now - MEMORY_DIGEST_LIMITS.WAIT_MS && this.readAt <= now - LOOKED_AT_MS) {
      state = settled(state, waiting.lines, waiting.saved === true, now);
      waiting = null;
      this.store(dir, state);
    }
    for (const card of this.deps.open()) if (card.id !== waiting?.card?.id) this.deps.close(card);
    if (!waiting || waiting.card) return;
    // A file that takes no write posts no card: nothing would know it.
    this.store(dir, state);
    const count = new Map<string, number>();
    for (const l of waiting.lines) count.set(l.botId, (count.get(l.botId) ?? 0) + 1);
    const bot = [...count].sort((a, b) => b[1] - a[1]).map(([id]) => this.deps.bot(id)).find((b) => b !== null);
    if (!bot) return;
    const id = this.deps.post(bot, waiting.lines.length);
    if (id) this.store(dir, { ...state, waiting: { ...waiting, card: { workspaceId: bot.workspaceId, id, botId: bot.id } } });
  }

  /** Whether a waiting line changes the bot's notes. Never throws: the tidy-up
   *  does not depend on this file. */
  holds(botId: string): boolean {
    try {
      const dir = this.deps.wmuxDir();
      return !!dir && !!this.waiting(dir).waiting?.lines.some((l) => l.botId === botId && l.target === 'memory' && l.op !== 'add');
    } catch (err) {
      console.warn(`[factory] memory digest: the waiting lines not read: ${String(err)}`);
      return false;
    }
  }

  read(): DigestReadResult {
    const dir = this.deps.wmuxDir();
    if (!dir) return { ok: false, error: 'memory is not running yet' };
    const { waiting } = this.waiting(dir);
    this.readAt = this.deps.now();
    return { ok: true, at: waiting?.at ?? null, lines: (waiting?.lines ?? []).flatMap((l) => this.view(dir, l)) };
  }

  /** The entry a line changes, as it is stored; the model and the owner read it
   *  as shownEntry. */
  private entry(dir: string, l: WaitingLine): string | undefined {
    return l.entry === undefined ? undefined : readMemoryView(dir, l.target, l.botId).entries.find((e) => entryHash(shownEntry(e)) === l.entry);
  }

  private view(dir: string, l: WaitingLine): DigestLineView[] {
    const bot = this.deps.bot(l.botId);
    if (!bot) return [];
    const entry = this.entry(dir, l);
    const from = l.from;
    const words = 'cardId' in from ? this.deps.words(bot, from.cardId) : this.deps.items(l.botId)?.items.find((i) => i.n === from.n)?.title;
    return [{
      id: l.id, op: l.op, target: l.target, botId: l.botId, botName: bot.name,
      ...(l.text !== undefined ? { text: l.text } : {}),
      ...(entry !== undefined ? { entry: shownEntry(entry) } : l.entry !== undefined ? { gone: true as const } : {}),
      from: { kind: 'cardId' in from ? 'message' : 'item', at: l.at, ...(words ? { words } : {}) },
    }];
  }

  answer(req: DigestAnswerRequest): DigestAnswerResult {
    const dir = this.deps.wmuxDir();
    if (!dir) return { ok: false, error: 'memory is not running yet' };
    const { state, waiting } = this.waiting(dir);
    if (!waiting || waiting.at !== req.at) return { ok: false, error: 'These lines are no longer waiting.' };
    const ticked = new Map(req.lines.map((l) => [l.id, l.text]));
    // A line whose entry changed was not the owner's no: it may come again.
    const gone = waiting.lines.filter((l) => !ticked.has(l.id) && l.op !== 'add' && this.entry(dir, l) === undefined);
    const skipped = waiting.lines.filter((l) => !ticked.has(l.id) && !gone.includes(l));
    const left: Extract<DigestAnswerResult, { ok: true }>['left'] = gone.map((l) => ({ id: l.id, why: 'changed' as const }));
    const on: WaitingLine[] = [];
    let saved = 0;
    for (const l of waiting.lines.filter((x) => ticked.has(x.id)).sort((a, b) => ORDER[a.op] - ORDER[b.op])) {
      const res = this.save(dir, l, ticked.get(l.id));
      if (res.ok) {
        saved += 1;
        continue;
      }
      const why = res.why ?? 'failed';
      left.push({ id: l.id, why, ...(res.over !== undefined ? { over: res.over } : {}) });
      if (why !== 'changed') on.push(l);
    }
    const now = this.deps.now();
    const next = on.length > 0
      // The card stays for what is still to decide.
      ? { ...state, ...remembered(state, skipped, now), waiting: { ...waiting, lines: waiting.lines.filter((l) => on.includes(l)), ...(saved > 0 ? { saved: true as const } : {}) } }
      : settled(state, skipped, saved > 0 || left.length > 0 || waiting.saved === true, now);
    try {
      this.store(dir, next);
    } catch (err) {
      this.unsaved = next;
      console.warn(`[factory] memory digest: the answer not recorded, tried again later: ${String(err)}`);
    }
    if (on.length === 0 && waiting.card) this.deps.close(waiting.card);
    return { ok: true, saved, left };
  }

  private save(dir: string, l: WaitingLine, text: string | undefined): Extract<MemorySaveResult, { ok: false }> | { ok: true } {
    const gone = this.entry(dir, l);
    if (!this.deps.bot(l.botId) || (l.op !== 'add' && gone === undefined)) return { ok: false, error: 'That entry changed since.', why: 'changed' };
    const res = saveDigestLine(dir, l.target, l.botId, l.op === 'drop' ? undefined : text ?? l.text, gone, l.target === 'memory' ? this.deps.record(l.botId) : undefined);
    if (res.ok) this.deps.saved(l.botId, l.target, gone, l.op === 'drop' ? undefined : res.text);
    return res;
  }

  /** A deleted bot's lines go, and the card moves on when it was in its 1:1. */
  botRemoved(botId: string): void {
    const dir = this.deps.wmuxDir();
    if (!dir) return;
    const { state, waiting } = this.waiting(dir);
    if (!waiting && !state.readTo?.[botId]) return;
    const { [botId]: _r, ...readTo } = state.readTo ?? {};
    const lines = waiting?.lines.filter((l) => l.botId !== botId) ?? [];
    const { waiting: _w, ...rest } = state;
    const card = waiting?.card && lines.length > 0 && waiting.card.botId !== botId ? { card: waiting.card } : {};
    this.store(dir, { ...rest, readTo, ...(waiting && lines.length > 0 ? { waiting: { at: waiting.at, lines, ...card, ...(waiting.saved ? { saved: true as const } : {}) } } : {}) });
    if (waiting?.card && !('card' in card)) this.deps.close(waiting.card);
    this.refresh();
  }
}

/** The start of an owner's card, as the dialog names it. Pure. */
export function messageStart(card: Pick<RoomCard, 'title' | 'body'>, max = 120): string {
  const text = (card.body?.trim() ? card.body : card.title).replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
