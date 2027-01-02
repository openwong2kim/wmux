// A bot's work items on disk: <wmuxDir>/factory/bot-items/<botId>.json,
// main-only, 0600, written whole through atomicWriteJSON. Every write of one
// bot's file (its work_item tool, the owner's main-window actions, the sync
// of its questions) runs through that bot's serial chain, so none is lost.
//
// Caps refuse; nothing is ever pushed out to make room. Only closed items
// older than WORK_ITEM_LIMITS.closedDays leave, so a bot that closes many
// items cannot push out one the owner cancelled (and with it the rule that
// the bot may not reopen it).
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJSON } from '../../daemon/util/atomicWrite';
import { createSerialChain } from '../deck/serialChain';
import { BOT_ID_RE } from '../../shared/bot';
import type { Handoff } from '../../shared/handoff';
import { secretValueKind } from '../../shared/secretGuard';
import {
  CHECKBACK_AFTER_DAYS, WORK_ITEM_LIMITS, WORK_ITEM_LINK_KINDS, WORK_ITEM_STATUSES, WORK_ITEM_TEXT_KEYS, isOpenWorkItemStatus,
  type WorkItem, type WorkItemEvent, type WorkItemLink, type WorkItemStatus, type WorkItemTextSource, type WorkItemsFile,
} from '../../shared/botWorkItem';
import { redactStoredSecrets } from './secretRedaction';

export interface Refusal { ok: false; code: string; message: string }
export const refuse = (code: string, message: string): Refusal => ({ ok: false, code, message });
type Done<T> = { ok: true } & T;

export function workItemsDir(wmuxDir: string): string {
  return path.join(wmuxDir, 'factory', 'bot-items');
}
export function workItemsFile(wmuxDir: string, botId: string): string | null {
  return BOT_ID_RE.test(botId) ? path.join(workItemsDir(wmuxDir), `${botId}.json`) : null;
}

const DAY = 86_400_000;
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const empty = (): WorkItemsFile => ({ version: 1, nextN: 1, items: [] });
const isStatus = (v: unknown): v is WorkItemStatus => typeof v === 'string' && (WORK_ITEM_STATUSES as readonly string[]).includes(v);
const isLinkKind = (v: unknown): v is WorkItemLink['kind'] => typeof v === 'string' && (WORK_ITEM_LINK_KINDS as readonly string[]).includes(v);
const optText = (v: unknown, max: number): boolean => v === undefined || (typeof v === 'string' && v.length <= max);
const optTime = (v: unknown): boolean => v === undefined || Number.isFinite(v);
const validTextFrom = (v: unknown): boolean => v === undefined || (object(v)
  && Object.entries(v).every(([k, src]) => (WORK_ITEM_TEXT_KEYS as readonly string[]).includes(k) && (src === 'owner' || src === 'clean')));

function validItem(v: unknown): v is WorkItem {
  if (!object(v)) return false;
  return Number.isSafeInteger(v.n) && Number(v.n) > 0
    && typeof v.title === 'string' && v.title.length > 0 && v.title.length <= WORK_ITEM_LIMITS.titleChars
    && optText(v.doneMeans, WORK_ITEM_LIMITS.doneMeansChars) && optText(v.note, WORK_ITEM_LIMITS.noteChars)
    && optText(v.waitingOn, WORK_ITEM_LIMITS.waitingOnChars) && isStatus(v.status)
    && Number.isSafeInteger(v.revision) && Number(v.revision) > 0
    && Array.isArray(v.links) && v.links.length <= WORK_ITEM_LIMITS.links
    && v.links.every((l) => object(l) && isLinkKind(l.kind) && typeof l.id === 'string' && l.id.length > 0 && l.id.length <= WORK_ITEM_LIMITS.linkIdChars)
    && (v.cancelledByOwner === undefined || v.cancelledByOwner === true)
    && optText(v.lastCommentPostId, 200)
    && validTextFrom(v.textFrom) && optTime(v.waitingSince) && optTime(v.checkedBackAt)
    && Number.isFinite(v.createdAt) && Number.isFinite(v.updatedAt) && (v.closedAt === undefined || Number.isFinite(v.closedAt))
    && Array.isArray(v.events) && v.events.length <= WORK_ITEM_LIMITS.events * 2
    && v.events.every((e) => object(e) && Number.isFinite(e.at) && ['bot', 'owner', 'system'].includes(String(e.by)) && typeof e.kind === 'string');
}

/** The file's contents, or null when it is not a work-items file this
 *  version wrote (it is then left alone and every write refused). */
export function parseWorkItems(raw: unknown): WorkItemsFile | null {
  if (!object(raw) || raw.version !== 1 || !Number.isSafeInteger(raw.nextN) || Number(raw.nextN) < 1 || !Array.isArray(raw.items)) return null;
  if (!raw.items.every(validItem)) return null;
  const items = raw.items as WorkItem[];
  if (new Set(items.map((i) => i.n)).size !== items.length || items.some((i) => i.n >= Number(raw.nextN))) return null;
  return { version: 1, nextN: Number(raw.nextN), items };
}

/** Bot text, ready to store: one line where `oneLine`, refused when it holds
 *  a key-shaped value, stored secrets masked, trimmed. */
export function prepareText(raw: unknown, max: number, what: string, oneLine: boolean): { ok: true; text: string } | Refusal {
  if (typeof raw !== 'string') return refuse('invalid', `${what} must be text`);
  const normalized = raw.replace(/\r\n?/g, '\n');
  if (oneLine && normalized.includes('\n')) return refuse('invalid', `${what} is one line`);
  const kind = normalized.split('\n').map(secretValueKind).find((k) => k !== null);
  if (kind) return refuse('unsafe', `refused: ${what} holds a key (${kind}); a secret goes through secret_request, never a work item`);
  const text = redactStoredSecrets(normalized).trim();
  if (!text) return refuse('invalid', `${what} is empty`);
  if (text.length > max) return refuse('invalid', `${what} is at most ${max} characters`);
  return { ok: true, text };
}

const titleKey = (title: string): string => title.toLowerCase().replace(/\s+/g, ' ').trim();

function pushEvent(item: WorkItem, event: WorkItemEvent): void {
  item.events.push(event);
  // Kept apart, so a bot's many writes never push out what the owner did.
  const owner = item.events.filter((e) => e.by === 'owner');
  const rest = item.events.filter((e) => e.by !== 'owner');
  const keep = new Set([...owner.slice(-WORK_ITEM_LIMITS.events), ...rest.slice(-WORK_ITEM_LIMITS.events)]);
  item.events = item.events.filter((e) => keep.has(e));
}

function touch(item: WorkItem, now: number): void {
  item.revision += 1;
  item.updatedAt = now;
}

function setStatus(item: WorkItem, status: WorkItemStatus, now: number): void {
  item.status = status;
  if (isOpenWorkItemStatus(status)) delete item.closedAt;
  else item.closedAt = now;
  if (status !== 'waiting') {
    delete item.waitingOn;
    delete item.waitingSince;
    if (item.textFrom) delete item.textFrom.waitingOn;
  }
}

/** Record where the text fields just written came from. */
function stampText(item: WorkItem, fields: BotTextFields, source: WorkItemTextSource): void {
  for (const key of WORK_ITEM_TEXT_KEYS) if (fields[key] !== undefined) item.textFrom = { ...item.textFrom, [key]: source };
}

const openCount = (file: WorkItemsFile): number => file.items.filter((i) => isOpenWorkItemStatus(i.status)).length;
const FULL = `you have ${WORK_ITEM_LIMITS.open} open work items; close or cancel some before adding more`;

/** Whether a question link is still open (queued or delivered): true, false,
 *  or null when main cannot tell. */
export type AskOpen = (handoffId: string) => boolean | null;

/** That, of the handoffs on record. */
export function askOpenOf(p: { handoff(id: string): Handoff | null | undefined }): AskOpen {
  return (id) => {
    try {
      const h = p.handoff(id);
      if (h === undefined) return null;
      if (h === null) return false;
      return h.status === 'queued' || h.status === 'delivered';
    } catch {
      return null;
    }
  };
}

export interface BotTextFields { title?: string; doneMeans?: string; note?: string; waitingOn?: string }

/** Ready-to-store text fields, every one checked. */
export function prepareFields(p: Record<string, unknown>): { ok: true; fields: BotTextFields } | Refusal {
  const fields: BotTextFields = {};
  const spec = [
    ['title', WORK_ITEM_LIMITS.titleChars, true],
    ['doneMeans', WORK_ITEM_LIMITS.doneMeansChars, false],
    ['note', WORK_ITEM_LIMITS.noteChars, false],
    ['waitingOn', WORK_ITEM_LIMITS.waitingOnChars, true],
  ] as const;
  for (const [key, max, line] of spec) {
    if (p[key] === undefined) continue;
    const r = prepareText(p[key], max, key, line);
    if (!r.ok) return r;
    fields[key] = r.text;
  }
  return { ok: true, fields };
}

/** Open work linked to an item, from what main holds: running workers by
 *  task id, open pull requests by number. Unknown state is left out. */
export interface OpenWork { workers: string[]; prs: number[] }
/** How a bot's close as done is judged: its item's open work, and the
 *  bot's prepared reason when it passed force. */
export interface DoneGuard { openWork: (item: WorkItem) => OpenWork; forceReason?: string;
  /** The card of a question, once it is raised: what question_close takes. */
  questionCard?: (handoffId: string) => string | null }

/** The refusal for closing as done over open work, naming each link. */
export function openWorkRefusal(n: number, work: OpenWork): Refusal | null {
  const parts = [
    ...work.workers.map((id) => `worker ${id} is running`),
    ...work.prs.map((pr) => `PR #${pr} is open`),
  ];
  if (parts.length === 0) return null;
  return refuse('open_work', `#${n} still has open work: ${parts.join('; ')}. Finish it, or pass force with a reason.`);
}

/** Whether moving to `status` is allowed for the bot, given the item's state
 *  after the write. */
function botStatusRefusal(item: WorkItem, status: WorkItemStatus, askOpen: AskOpen, guard?: DoneGuard): Refusal | null {
  if (item.cancelledByOwner && isOpenWorkItemStatus(status)) return refuse('not_authorized', 'the owner cancelled this item; you may not reopen it');
  // Not for force: the bot can close a question of its own that needs no
  // answer. One main cannot judge (null) never blocks.
  if (status === 'done') {
    const asks = item.links.filter((l) => l.kind === 'ask' && askOpen(l.id) === true).map((l) => l.id);
    if (asks.length > 0) {
      const each = asks.map((id) => {
        const card = guard?.questionCard?.(id);
        return card ? `card ${card}` : `${id}, which waits behind another question and has no card yet`;
      });
      return refuse('open_question', `#${item.n} still has an open question to the owner: ${each.join('; ')}. Wait for the answer, or close it by its card with question_close when it needs none.`);
    }
  }
  if (status === 'done' && guard && !guard.forceReason) {
    const why = openWorkRefusal(item.n, guard.openWork(item));
    if (why) return why;
  }
  if (status === 'waiting' && !item.waitingOn) return refuse('invalid', 'waiting needs waitingOn: one line on what it waits for');
  if (status === 'needs_you' && !item.links.some((l) => l.kind === 'ask' && askOpen(l.id) === true)) {
    return refuse('invalid', 'needs_you needs a link to an open question of yours: ask the owner with ask_person, then link it (kind ask, its handoff id)');
  }
  return null;
}

export function botAdd(file: WorkItemsFile, fields: BotTextFields, status: WorkItemStatus | undefined, now: number): Done<{ item: WorkItem }> | Refusal {
  if (!fields.title) return refuse('invalid', 'title is required');
  const s = status ?? 'planned';
  if (s !== 'planned' && s !== 'working') return refuse('invalid', 'a new item starts planned or working');
  if (openCount(file) >= WORK_ITEM_LIMITS.open) return refuse('full', FULL);
  const key = titleKey(fields.title);
  if (file.items.some((i) => i.cancelledByOwner && titleKey(i.title) === key)) {
    return refuse('not_authorized', 'the owner cancelled an item with this title; ask the owner before taking it on again');
  }
  const item: WorkItem = {
    n: file.nextN, title: fields.title, status: s, revision: 1, links: [], createdAt: now, updatedAt: now, events: [],
    ...(fields.doneMeans ? { doneMeans: fields.doneMeans } : {}), ...(fields.note ? { note: fields.note } : {}),
  };
  // Bot text reaches here only past workItemTextRefusal: a clean, non-guest wake.
  stampText(item, fields, 'clean');
  pushEvent(item, { at: now, by: 'bot', kind: 'made', status: s });
  file.nextN += 1;
  file.items.push(item);
  return { ok: true, item };
}

export function botUpdate(file: WorkItemsFile, n: number, fields: BotTextFields, status: WorkItemStatus | undefined, askOpen: AskOpen, now: number, guard?: DoneGuard): Done<{ item: WorkItem }> | Refusal {
  const item = file.items.find((i) => i.n === n);
  if (!item) return refuse('not_found', `no work item #${n}`);
  if (!status && Object.keys(fields).length === 0) return refuse('invalid', 'nothing to change');
  const wasOpen = isOpenWorkItemStatus(item.status);
  // Its words stay as the owner cancelled them: a renamed item would let the
  // bot add the cancelled title again.
  if (item.cancelledByOwner && Object.keys(fields).length > 0) {
    return refuse('not_authorized', 'the owner cancelled this item; its words stay as they are');
  }
  if (fields.title) {
    const key = titleKey(fields.title);
    if (file.items.some((i) => i !== item && i.cancelledByOwner && titleKey(i.title) === key)) {
      return refuse('not_authorized', 'the owner cancelled an item with this title; ask the owner before taking it on again');
    }
  }
  const waitingOnChanged = fields.waitingOn !== undefined && fields.waitingOn !== item.waitingOn;
  Object.assign(item, fields);
  // Bot text reaches here only past workItemTextRefusal: a clean, non-guest wake.
  stampText(item, fields, 'clean');
  if (status) {
    if (!wasOpen && isOpenWorkItemStatus(status) && openCount(file) >= WORK_ITEM_LIMITS.open) return refuse('full', FULL);
    const why = botStatusRefusal(item, status, askOpen, guard);
    if (why) return why;
    // A forced close is recorded with its reason only when work was open.
    const forced = status === 'done' && guard?.forceReason && openWorkRefusal(item.n, guard.openWork(item)) ? guard.forceReason : undefined;
    setStatus(item, status, now);
    pushEvent(item, { at: now, by: 'bot', kind: 'status', status, ...(forced ? { forced: true as const, reason: forced } : {}) });
  } else if (item.status === 'waiting' && !item.waitingOn) {
    return refuse('invalid', 'waiting needs waitingOn');
  }
  // Setting waiting (again) or a new waitingOn starts a new waiting episode.
  if (item.status === 'waiting' && (status === 'waiting' || waitingOnChanged)) item.waitingSince = now;
  if (Object.keys(fields).length > 0) pushEvent(item, { at: now, by: 'bot', kind: 'edited' });
  touch(item, now);
  return { ok: true, item };
}

export function botLink(file: WorkItemsFile, n: number, link: WorkItemLink, now: number): Done<{ item: WorkItem }> | Refusal {
  const item = file.items.find((i) => i.n === n);
  if (!item) return refuse('not_found', `no work item #${n}`);
  if (!isOpenWorkItemStatus(item.status)) return refuse('invalid', 'link work to an open item');
  if (item.links.some((l) => l.kind === link.kind && l.id === link.id)) return { ok: true, item };
  if (item.links.length >= WORK_ITEM_LIMITS.links) return refuse('full', `an item links at most ${WORK_ITEM_LIMITS.links} things`);
  item.links.push({ kind: link.kind, id: link.id });
  pushEvent(item, { at: now, by: 'bot', kind: 'linked' });
  touch(item, now);
  return { ok: true, item };
}

/** How a refusal says that the owner cancelled the item (botNotices.ts). */
export const OWNER_CANCELLED_ITEM = 'was cancelled by the owner';

/** Why `count` new tasks may not start for item `n` of this bot's file (null:
 *  the file cannot be read), or null. Main asks at the fan-out's call and
 *  again right before each launch, there with 0: links that filled up since
 *  stop no start (the task then runs unlinked). The first sentence is also shown to the
 *  owner (botNotices.ts plainStartFailure); the rest says what to do next.
 *  Pure. */
export function taskItemRefusal(file: WorkItemsFile | null, n: number, count: number): string | null {
  const instead = 'start without work_item';
  if (!file) return `work item #${n} cannot be read now. Try again, or ${instead}.`;
  const item = file.items.find((i) => i.n === n);
  if (!item) return `work item #${n} is not one of this bot's. Take a number from work_item list, or ${instead}.`;
  if (item.cancelledByOwner) return `work item #${n} ${OWNER_CANCELLED_ITEM}. Do not start its work; ask the owner first if it is still needed.`;
  if (!isOpenWorkItemStatus(item.status)) return `work item #${n} is ${item.status}. Reopen it with work_item update (status working), or ${instead}.`;
  // The last link is kept for a question: without one the bot could never
  // move the item to needs_you.
  const kept = item.links.some((l) => l.kind === 'ask') ? 0 : 1;
  const room = Math.max(0, WORK_ITEM_LIMITS.links - kept - item.links.length);
  if (count > room) return `work item #${n} has room for ${room} more task${room === 1 ? '' : 's'}${kept ? ' (its last link is kept for a question)' : ''} and this needs ${count}. Start fewer tasks, or ${instead}.`;
  return null;
}

/** Link a task main just started to the item it was started for; why it was
 *  not, or null. Main's own write: the bot's byte cap cannot refuse it once
 *  the worker runs. */
export async function linkStartedTask(store: BotWorkItemStore, botId: string, n: number, taskId: string): Promise<string | null> {
  const r = await store.mutate(botId, 'system', (file, now): { ok: true } | Refusal => {
    const why = taskItemRefusal(file, n, 1);
    // What is wrong, without the step for a start: the task runs already.
    return why ? refuse('invalid', why.split('. ')[0]) : botLink(file, n, { kind: 'task', id: taskId }, now);
  });
  return r.ok ? null : (r as Refusal).message;
}

/** The bot's open item a task is linked to, or null. */
export function itemOfTask(file: WorkItemsFile | null, taskId: string): WorkItem | null {
  return file?.items.find((i) => isOpenWorkItemStatus(i.status) && i.links.some((l) => l.kind === 'task' && l.id === taskId)) ?? null;
}

/** Main asked the owner about a stopped task (gateStop.ts): its item, if it has
 *  one, waits for them on that question. Link and status are one write, so an
 *  item with the link is left as it is. Throws when nothing could be written. */
export async function waitOnStopQuestion(store: BotWorkItemStore, botId: string, taskId: string, askId: string, askOpen: AskOpen): Promise<void> {
  const r = await store.mutate(botId, 'system', (file, now): { ok: boolean } => {
    const item = itemOfTask(file, taskId);
    if (!item) return { ok: false };
    if (item.links.some((l) => l.kind === 'ask' && l.id === askId)) return { ok: true };
    // Full: a link is kept for a question (taskItemRefusal), so an older
    // question holds it, and gives way once it is closed.
    if (item.links.length >= WORK_ITEM_LIMITS.links) {
      const old = item.links.findIndex((l) => l.kind === 'ask' && askOpen(l.id) === false);
      if (old < 0) return { ok: false };
      item.links.splice(old, 1);
    }
    item.links.push({ kind: 'ask', id: askId });
    setStatus(item, 'needs_you', now);
    pushEvent(item, { at: now, by: 'system', kind: 'status', status: 'needs_you' });
    touch(item, now);
    return { ok: true };
  });
  if ('code' in r) throw new Error(r.message);
}

/** The owner moves items: all or none, each at the revision the owner saw.
 *  Cancelling marks it owner-cancelled; moving one back to open clears it. */
export function ownerStatus(file: WorkItemsFile, items: ReadonlyArray<{ n: number; expectedRevision: number }>, status: WorkItemStatus, now: number): Done<{ items: WorkItem[] }> | { ok: false; code: 'not_found' | 'revision_conflict' | 'invalid_request' | 'full' } {
  const found: WorkItem[] = [];
  for (const want of items) {
    const item = file.items.find((i) => i.n === want.n);
    if (!item) return { ok: false, code: 'not_found' };
    if (item.revision !== want.expectedRevision) return { ok: false, code: 'revision_conflict' };
    found.push(item);
  }
  // The owner sets waiting or needs_you through the bot (a comment), since
  // both need what only the bot knows: what it waits on, or its question.
  if (status === 'waiting' || status === 'needs_you') return { ok: false, code: 'invalid_request' };
  if (isOpenWorkItemStatus(status) && openCount(file) + found.filter((i) => !isOpenWorkItemStatus(i.status)).length > WORK_ITEM_LIMITS.open) {
    return { ok: false, code: 'full' };
  }
  for (const item of found) {
    setStatus(item, status, now);
    if (status === 'cancelled') {
      item.cancelledByOwner = true;
      pushEvent(item, { at: now, by: 'owner', kind: 'cancelled_by_owner' });
    } else {
      if (isOpenWorkItemStatus(status)) delete item.cancelledByOwner;
      pushEvent(item, { at: now, by: 'owner', kind: 'status', status });
    }
    touch(item, now);
  }
  return { ok: true, items: found };
}

export function ownerComment(file: WorkItemsFile, n: number, expectedRevision: number, clientPostId: string, now: number): Done<{ item: WorkItem }> | { ok: false; code: 'not_found' | 'revision_conflict' } {
  const item = file.items.find((i) => i.n === n);
  if (!item) return { ok: false, code: 'not_found' };
  // A retry of the comment last recorded: nothing new to record, it is sent again.
  if (item.lastCommentPostId === clientPostId) return { ok: true, item };
  if (item.revision !== expectedRevision) return { ok: false, code: 'revision_conflict' };
  item.lastCommentPostId = clientPostId;
  pushEvent(item, { at: now, by: 'owner', kind: 'comment' });
  touch(item, now);
  return { ok: true, item };
}

/** needs_you items whose every question has left open (answered, dropped,
 *  expired, gone) go back to working. A question main cannot judge now
 *  (null) is left for a later pass. Returns whether anything changed. */
export function reconcileAsks(file: WorkItemsFile, askOpen: AskOpen, now: number): boolean {
  let changed = false;
  for (const item of file.items) {
    if (item.status !== 'needs_you') continue;
    const states = item.links.filter((l) => l.kind === 'ask').map((l) => askOpen(l.id));
    if (states.some((s) => s !== false)) continue;
    setStatus(item, 'working', now);
    pushEvent(item, { at: now, by: 'system', kind: 'ask_closed', status: 'working' });
    touch(item, now);
    changed = true;
  }
  return changed;
}

/** Whether a waiting item is due a check-back: its episode is
 *  CHECKBACK_AFTER_DAYS old and not checked back yet, no question of it may
 *  still be open (an answer wakes the bot), the owner did not cancel it, and
 *  every text field it holds is known to come from the owner or a clean
 *  wake (unknown never becomes clean). Pure. */
export function checkbackDue(item: WorkItem, askOpen: AskOpen, now: number): boolean {
  if (item.status !== 'waiting' || item.cancelledByOwner || item.waitingSince === undefined) return false;
  if (now - item.waitingSince < CHECKBACK_AFTER_DAYS * DAY) return false;
  if (item.checkedBackAt !== undefined && item.checkedBackAt > item.waitingSince) return false;
  if (item.links.some((l) => l.kind === 'ask' && askOpen(l.id) !== false)) return false;
  return textKnownClean(item);
}

/** Whether every text field the item holds came from the owner or a clean wake. Pure. */
export function textKnownClean(item: WorkItem): boolean {
  return WORK_ITEM_TEXT_KEYS.every((k) => item[k] === undefined || item.textFrom?.[k] === 'owner' || item.textFrom?.[k] === 'clean');
}

/** Mark items checked back: a system event and the time, with no revision
 *  bump and no updatedAt change, so staleness and the owner's view stay. */
export function markCheckedBack(file: WorkItemsFile, ns: readonly number[], now: number): boolean {
  let changed = false;
  for (const item of file.items) {
    if (!ns.includes(item.n)) continue;
    item.checkedBackAt = now;
    pushEvent(item, { at: now, by: 'system', kind: 'checked_back' });
    changed = true;
  }
  return changed;
}

/** Closed items past their days leave; nothing else ever does. One the
 *  owner cancelled stays, cut down to its title, so the bot still may not
 *  add it again. */
export function expireClosed(file: WorkItemsFile, now: number): boolean {
  const cutoff = now - WORK_ITEM_LIMITS.closedDays * DAY;
  const before = JSON.stringify(file.items);
  file.items = file.items.flatMap((i): WorkItem[] => {
    if (isOpenWorkItemStatus(i.status) || (i.closedAt ?? i.updatedAt) > cutoff) return [i];
    if (!i.cancelledByOwner) return [];
    return [{ n: i.n, title: i.title, status: i.status, revision: i.revision, links: [], cancelledByOwner: true,
      createdAt: i.createdAt, updatedAt: i.updatedAt, ...(i.closedAt !== undefined ? { closedAt: i.closedAt } : {}), events: [] }];
  });
  return JSON.stringify(file.items) !== before;
}

/** Whether a bot's search finds the item (savedSearch.ts): open, or closed in
 *  the last WORK_ITEM_LIMITS.closedDays, and not one the owner cancelled. Pure. */
export function itemSearched(item: WorkItem, now: number): boolean {
  return !item.cancelledByOwner && (isOpenWorkItemStatus(item.status) || (item.closedAt ?? item.updatedAt) > now - WORK_ITEM_LIMITS.closedDays * DAY);
}

/** The size of the file as atomicWriteJSON writes it (indented). */
export const fileBytes = (file: WorkItemsFile): number => Buffer.byteLength(JSON.stringify(file, null, 2), 'utf8');

const changeListeners = new Set<(botId: string) => void>();
/** Told after a bot's items changed on disk; returns the unsubscribe. */
export function onWorkItemsChanged(fn: (botId: string) => void): () => void {
  changeListeners.add(fn);
  return () => { changeListeners.delete(fn); };
}

export type Writer = 'bot' | 'owner' | 'system';

export class BotWorkItemStore {
  private readonly cache = new Map<string, WorkItemsFile>();
  private readonly chains = new Map<string, ReturnType<typeof createSerialChain>>();
  constructor(private readonly wmuxDir: string, private readonly now: () => number = Date.now,
    private readonly write: (file: string, value: unknown) => Promise<void> = (file, value) => atomicWriteJSON(file, value, { durable: true })) {}

  private chain(botId: string): ReturnType<typeof createSerialChain> {
    let c = this.chains.get(botId);
    if (!c) { c = createSerialChain(); this.chains.set(botId, c); }
    return c;
  }

  /** The bot's items as stored, or null when its file cannot be read (it is
   *  then never written over). */
  read(botId: string): WorkItemsFile | null {
    const cached = this.cache.get(botId);
    if (cached) return structuredClone(cached);
    const file = workItemsFile(this.wmuxDir, botId);
    if (!file) return null;
    let parsed: WorkItemsFile | null;
    try {
      parsed = parseWorkItems(JSON.parse(fs.readFileSync(file, 'utf8')));
    } catch (err) {
      // No file yet is an empty list; any other failure (a directory it
      // cannot search, say) is unreadable, not empty.
      parsed = (err as NodeJS.ErrnoException).code === 'ENOENT' ? empty() : null;
    }
    if (!parsed) return null;
    this.cache.set(botId, parsed);
    return structuredClone(parsed);
  }

  /** One write of the bot's file, in its turn. `fn` changes the copy it is
   *  given; a refusal writes nothing. A bot's write that would take the file
   *  past its byte cap is refused (`full`), unless it only moves statuses
   *  (`grows: false`); the owner's and main's are not, being bounded by the
   *  items that are there. */
  async mutate<T extends { ok: boolean }>(botId: string, by: Writer, fn: (file: WorkItemsFile, now: number) => T, opts: { grows?: boolean } = {}): Promise<T | Refusal> {
    return this.chain(botId)(async () => {
      const current = this.read(botId);
      const target = workItemsFile(this.wmuxDir, botId);
      if (!current || !target) return refuse('unavailable', 'the work items file cannot be read; it is left as it is');
      const now = this.now();
      const base = structuredClone(current);
      const expired = expireClosed(base, now);
      const next = structuredClone(base);
      const result = fn(next, now);
      if (!result.ok) {
        // Only the expiry is written; the refused change is dropped.
        if (expired) await this.persist(botId, target, base);
        return result;
      }
      // A status move (closing included) adds only bounded bookkeeping, so
      // a full file never stops the bot from closing items.
      if (by === 'bot' && opts.grows !== false && fileBytes(next) > WORK_ITEM_LIMITS.fileBytes) {
        return refuse('full', 'your work items are full; close or cancel some, and keep notes short');
      }
      if (JSON.stringify(next) !== JSON.stringify(current)) await this.persist(botId, target, next);
      return result;
    });
  }

  private async persist(botId: string, target: string, next: WorkItemsFile): Promise<void> {
    await this.write(target, next);
    this.cache.set(botId, structuredClone(next));
    for (const fn of changeListeners) { try { fn(botId); } catch { /* a listener never fails a write */ } }
  }

  /** The bot is gone: its file goes with it. */
  async remove(botId: string): Promise<void> {
    await this.chain(botId)(async () => {
      this.cache.delete(botId);
      const file = workItemsFile(this.wmuxDir, botId);
      // The writer's previous snapshot holds the same words.
      if (file) for (const f of [file, `${file}.bak`]) fs.rmSync(f, { force: true });
    });
    this.chains.delete(botId);
  }

  /** Wait for every queued write. */
  async flush(): Promise<void> {
    await Promise.all([...this.chains.values()].map((c) => c(async () => undefined)));
  }
}

let current: BotWorkItemStore | null = null;
export function setBotWorkItemStore(store: BotWorkItemStore | null): void { current = store; }
export function getBotWorkItemStore(): BotWorkItemStore | null { return current; }
