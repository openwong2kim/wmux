// ─── Bot memory digest — what it reads, and its state (main) ───────────────
//
// The rules are shared/botMemoryDigest.ts; the nightly call is
// botMemoryDigestRun.ts. What a digest reads is decided here, by what main
// stored: a card of the owner's in the bot's 1:1, and a wake of that bot on
// record that says the words are the owner's own. A card with no such wake
// cannot be told and is left out: so is an older one of a busy night, when the
// queue had to forget its wake.
//
// State, in `<wmuxDir>/factory/memory-digest.json` (main-owned, 0600):
//   lastNight   the local date of the last night that ran
//   skipUntil   after a usage limit or sign-in trouble, no try before this
//   readTo      per bot: messages and items up to here were read
//   waiting     the lines the owner has not answered, for a day, and the card
//               that asks. They name their message and the entry they change
//               (by hash), and quote neither: what the owner removes stays
//               nowhere else (botMemoryDigestCard.ts)
//   skipped     hashes of lines the owner said no to, for 30 days
//   skips       cards in a row with nothing saved
//   pausedUntil after SKIPS of them, no digest before this

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { BotProfile } from '../../shared/bot';
import type { MemoryTarget } from '../../shared/botMemory';
import { MEMORY_DIGEST_LIMITS, lineKey, ownWordsOnly, type DigestLine, type DigestOp, type DigestSource } from '../../shared/botMemoryDigest';
import type { WorkItemsFile } from '../../shared/botWorkItem';
import { assertNotLiveWmuxPath } from '../../shared/constants';
import { dmThreadId, isGuestSourcedCard, type RoomCard } from '../../shared/room';
import { secretValueKind } from '../../shared/secretGuard';
import type { WakeItem } from '../../shared/wake';
import { textKnownClean } from './botWorkItems';
import { humanCardIdOfRun } from './humanMessage';
import { cardWords } from './webAddresses';

export const MEMORY_DIGEST_FILENAME = 'memory-digest.json';

/** Whether one wake says its message is the owner's own words, to its bot
 *  alone: not a suggestion's, not drafted, not to a group or several bots, not
 *  wmux's own sentence that asks for a skill, nothing from a connected folder. */
function ownWords(item: Pick<WakeItem, 'reason'>): boolean {
  const r = item.reason;
  return r.kind === 'human' && !r.suggestion && !r.drafted && !r.room && !r.roomWide && !r.roomAnswerer && !r.lead && !r.learn && !r.noSearch && !r.readFolders;
}

/** The owner's own messages to `botId` after `since`, oldest first. */
export function digestMessages(cards: readonly RoomCard[], wakes: readonly Pick<WakeItem, 'botId' | 'reason'>[], botId: string, since: number): DigestSource[] {
  const dm = dmThreadId(botId);
  return cards.flatMap((c): DigestSource[] => {
    if (c.kind !== 'human' || c.actor.kind !== 'human' || c.threadId !== dm || c.at <= since || isGuestSourcedCard(c)) return [];
    if (c.attachments?.length || c.routed || c.refs?.botIds?.some((id) => id !== botId)) return [];
    const of = wakes.filter((w) => w.reason.kind === 'human' && (w.reason.clientMessageId === c.id || humanCardIdOfRun(w.reason.runId) === c.id));
    if (of.length === 0 || !of.every((w) => w.botId === botId && ownWords(w))) return [];
    const said = cardWords(c);
    if (said.length > MEMORY_DIGEST_LIMITS.MESSAGE_MAX || said.split('\n').some((l) => secretValueKind(l) !== null)) return [];
    const text = ownWordsOnly(said);
    return text ? [{ kind: 'message', cardId: c.id, at: c.at, text }] : [];
  });
}

/** The work items finished after `since`, every text of theirs the owner's or
 *  from a clean wake, and none (`fromFolder`) from a folder the owner connected:
 *  another bot may not have been given it. */
export function digestItems(file: WorkItemsFile | null, since: number, fromFolder: (texts: readonly string[]) => boolean): DigestSource[] {
  return (file?.items ?? []).flatMap((i): DigestSource[] => {
    if (i.status !== 'done' || (i.closedAt ?? 0) <= since || !textKnownClean(i)) return [];
    const texts = [i.title, i.doneMeans, i.note].filter((x): x is string => !!x);
    const text = texts.join(' | ');
    return secretValueKind(text) === null && !fromFolder(texts) ? [{ kind: 'item', n: i.n, at: i.closedAt as number, text }] : [];
  });
}

/** Everything one call reads, oldest first, the newest kept when it is too
 *  much; null when there is too little for a call. */
export function digestSources(bot: Pick<BotProfile, 'id'>, cards: readonly RoomCard[], wakes: readonly Pick<WakeItem, 'botId' | 'reason'>[], items: WorkItemsFile | null, since: number, fromFolder: (texts: readonly string[]) => boolean): DigestSource[] | null {
  const messages = digestMessages(cards, wakes, bot.id, since);
  const done = digestItems(items, since, fromFolder);
  if (messages.length < MEMORY_DIGEST_LIMITS.MIN_MESSAGES && done.length === 0) return null;
  let left = MEMORY_DIGEST_LIMITS.INPUT_MAX;
  const kept: DigestSource[] = [];
  for (const s of [...messages, ...done].sort((a, b) => b.at - a.at)) {
    left -= s.text.length;
    if (left < 0) break;
    kept.unshift(s);
  }
  return kept.length > 0 ? kept : null;
}

/** A waiting line: its entry by hash, its source by name. */
export interface WaitingLine {
  id: string;
  /** skipHash of the line as proposed. */
  h: string;
  botId: string;
  op: DigestOp;
  target: MemoryTarget;
  text?: string;
  entry?: string;
  from: { cardId: string } | { n: number };
  at: number;
}

/** The card that asks, and the bot whose 1:1 it is in. */
export interface DigestCardRef { workspaceId: string; id: string; botId: string }

export interface DigestState {
  version: 1;
  lastNight?: string;
  skipUntil?: number;
  pausedUntil?: number;
  readTo?: Record<string, number>;
  /** `saved`: an answer saved some of its lines already. */
  waiting?: { at: number; lines: WaitingLine[]; card?: DigestCardRef; saved?: true };
  skips?: number;
  skipped?: Array<{ h: string; at: number }>;
}

const hash = (s: string): string => createHash('sha256').update(s).digest('hex');
export const entryHash = hash;
export const skipHash = (line: Pick<DigestLine, 'op' | 'target' | 'text' | 'entry'>): string => hash(lineKey(line));

const stateFile = (wmuxDir: string): string => path.join(wmuxDir, 'factory', MEMORY_DIGEST_FILENAME);

/** The state, without the skipped lines over their time. Missing: none yet. Unreadable or
 *  not one: throws, so nothing writes an empty one over it. */
export function readDigestState(wmuxDir: string, now: number): DigestState {
  let text: string;
  try {
    text = fs.readFileSync(stateFile(wmuxDir), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1 };
    throw err;
  }
  const raw = JSON.parse(text) as DigestState;
  if (!raw || raw.version !== 1) throw new Error(`${MEMORY_DIGEST_FILENAME} is not a digest state file`);
  const { skipped, ...rest } = raw;
  const still = (skipped ?? []).filter((s) => s.at > now - MEMORY_DIGEST_LIMITS.SKIPPED_MS);
  return {
    ...rest,
    ...(still.length > 0 ? { skipped: still } : {}),
  };
}

export function writeDigestState(wmuxDir: string, state: DigestState): void {
  const file = stateFile(wmuxDir);
  assertNotLiveWmuxPath(file);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(state), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* the write already failed */ }
    throw err;
  }
}
