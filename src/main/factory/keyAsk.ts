// ─── A start the owner is asked about first ────────────────────────────────
//
// A bot's fan-out that carries a key with the `ask` rule (vaultAccess.ts)
// does not start: main shows the owner an approval card (`key_use`,
// approvals.ts) with the keys, the connections they belong to and where
// those lead, and every task's whole text as the worker would read it. Allow
// makes a permit (keyPermits.ts) for exactly that fan-out and hands the
// request to the held fan-outs (heldFanouts.ts), which wake the bot with its
// arguments once a worker slot is free; the bot starts it from that turn.
//
// What the card shows is what the permit is for: `fingerprint` covers the
// bot, the arguments, the keys and the connections' records. Allow echoes it,
// and it is worked out again then, so a connection changed since is a new
// question. Text that could not be shown whole and as it is (too long, a
// stored value or an invisible character in it) is not asked about.
//
// Why a start is asked about is its caller's (AskReason): what it is about, the
// lines right above the buttons, what the permit is for, and when the question
// has no answer any more. There are three: a key that asks before each use
// (keyReason), a message that adds files to a task whose list the owner read
// (filesReason), and a conversation that holds both outside text and what the bot
// read in the owner's connected folders (leaveReason): the task's text could
// carry the one out because the other said so.
//
// The questions live in memory, like the permits. `key-asks.json` holds only
// which cards are open (names, titles, no text): after a restart those cards
// close and their bots are told to ask again.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BotBinding } from '../../shared/bot';
import type { ApprovalKeyUse, KeyUseClosed } from '../../shared/botApproval';
import type { Connector } from '../../shared/botConnector';
import { ADD_FILES_PREFIX, shownPath } from '../../shared/agreedFiles';
import { hasHiddenText } from '../../shared/botTextScan';
import { UNKNOWN_FOLDER, parseThreadId, type CardNotice, type ThreadId } from '../../shared/room';
import type { HeldFanoutArgs } from '../../shared/wake';
import type { HeldFanoutRequest } from '../pipe/handlers/fanout.rpc';
import { atomicReadJSONSync, atomicWriteJSONSync } from '../../daemon/util/atomicWrite';
import type { ApprovalService, StoredApproval } from './approvals';
import type { BotNoticeInput } from './botNotices';
import { HELD_ARGS_MAX_BYTES, sanitizeHeldFanoutArgs } from './heldFanouts';
import { connectionDigest, dropKeyPermits, findKeyPermit, grantKeyPermit, type PermitItem } from './keyPermits';
import { redactStoredSecretsDeep } from './secretRedaction';
import type { SecretStore } from './secretStore';
import type { SecretUseLog } from './vaultLog';
import { homeShortPath } from './botCreate';
import { conversationRemembers, foldersOfWords } from './conversationMarks';
import { ownRepoOfTask } from './ownRepo';
import type { AddsFiles } from './taskFiles';
import { conversationHoldsBoth, routineHoldsBoth } from './wakeTaint';

export const KEY_ASKS_FILENAME = 'key-asks.json';
/** Of a kept question's subject and of a task's title. */
const SUBJECT_MAX = 4000;
/** Words that fit a notice (BOT_NOTICE_LIMITS.BODY_MAX, FACT_LIMITS.PAYLOAD_MAX_BYTES). */
const NOTICE_WORDS_BYTES = 900;
const NOTICE_FOLDERS_BYTES = 900;

/** Why a start is put to the owner. */
export interface AskReason {
  /** What the permit is for: part of the fingerprint, checked where it counts. */
  items: readonly PermitItem[];
  /** What it is about, in the bot's words: "the use of NPM_TOKEN". */
  subject: string;
  /** The card's title: in English, and by its code. */
  title: string;
  notice: CardNotice;
  /** The keys the card names, and the log's line of a question that ends. */
  keys: ApprovalKeyUse['keys'];
  /** Keys the tasks get without being asked about. */
  also?: ApprovalKeyUse['also'];
  /** The lines right above the buttons, the last one nearest to them. */
  above: ApprovalKeyUse['above'];
  /** Why the question has no answer any more, or null. The connections are
   *  looked at apart from it. */
  closedNow(): KeyUseClosed | null;
}

/** Words for a worker that is there already. */
export interface WorkerWords { tool: 'worker_message' | 'worker_resume'; taskId: string; text: string }

/** What the owner is asked about: a fan-out, or words to a worker. */
export interface KeyAskInput {
  /** Set: these words, not a fan-out. After the yes the bot sends them itself. */
  words?: WorkerWords;
  bot: BotBinding;
  /** The request as a hold keeps it; its `args` are the bot's own. */
  request: HeldFanoutRequest;
  /** Why the owner is asked. */
  reason: AskReason;
  /** The fan-out's connections, as the library has them now. */
  connectors: readonly Connector[];
  /** The repository its workers run in. */
  repo?: string;
  /** Words: the connected folders they come from. */
  from?: readonly string[];
  /** Its tasks as their workers read them. */
  tasks: ApprovalKeyUse['tasks'];
}

type Fingerprinted = Pick<KeyAskInput, 'connectors' | 'words'> & { botId: string; args: HeldFanoutArgs; items: readonly PermitItem[] };

/** What the owner's yes is for (sha256). Pure. */
export function keyAskFingerprint(a: Fingerprinted): string {
  const connectors = a.connectors.map(connectionDigest);
  // The white space around a text is no part of the task (fanout.rpc trims it).
  // The same words to the same worker are one question, with a message or a
  // resume: a resume whose words did not get in goes on as a message.
  // The work item is no part of the task either (heldFanoutFingerprint).
  const args = JSON.stringify(a.words ? { taskId: a.words.taskId, text: a.words.text } : { ...a.args, work_item: undefined }, (_k, v: unknown) => (typeof v === 'string' ? v.trim() : v));
  return createHash('sha256').update(JSON.stringify([a.botId, args, a.items.map((i) => `${i.kind}:${i.id}`).sort(), connectors])).digest('hex');
}

/** The keys `keys` ask the owner before each use of them (vaultAccess.ts).
 *  `all`: every key the tasks get. */
export function keyReason(a: { bot: { botId: string; name: string }; keys: readonly string[]; all: readonly string[]; connectors: readonly Connector[]; readOutside: boolean }, storeOf: () => Pick<SecretStore, 'accessRefusal' | 'asking' | 'locked'> | null): AskReason {
  const names = a.keys.join(', ');
  const of = (name: string): string | undefined => a.connectors.find((c) => c.secrets.some((s) => s.secret === name))?.name;
  const also = [...new Set(a.all)].filter((k) => !a.keys.includes(k));
  const ask = { botId: a.bot.botId, names: a.keys.filter((k) => !of(k)), connectionNames: a.keys.filter((k) => !!of(k)) };
  return {
    items: a.keys.map((id) => ({ kind: 'key' as const, id })),
    subject: `the use of ${names}`,
    title: `Let ${a.bot.name}'s task use ${names}?`,
    notice: { code: 'key.ask', args: { bot: a.bot.name, keys: names } },
    keys: a.keys.map((name) => ({ name, ...(of(name) ? { connection: of(name) } : {}) })),
    ...(also.length > 0 ? { also } : {}),
    above: [{ code: 'messages' }, ...(a.readOutside ? [{ code: 'outside' as const }] : [])],
    closedNow() {
      const store = storeOf();
      if (!store) return 'key';
      if (store.locked) return 'locked';
      if (store.accessRefusal(ask)) return 'key';
      return store.asking(ask).length < a.keys.length ? 'not_asked' : null;
    },
  };
}

const LEAVE_WORDS: Readonly<Record<WorkerWords['tool'] | 'fanout_start', { what: string; title: (bot: string) => string; code: string }>> = {
  fanout_start: { what: 'a start', title: (bot) => `Let ${bot} start this task?`, code: 'start.ask' },
  worker_message: { what: 'a message to a worker', title: (bot) => `Let ${bot} send this to its worker?`, code: 'message.ask' },
  worker_resume: { what: 'a worker\'s resume with words', title: (bot) => `Let ${bot} resume its worker with this?`, code: 'resume.ask' },
};

/** The task a bot's words go to (workerMessage.ts wordsTask). */
export interface WordsTask { title: string; preset?: string; repoKey?: string; gitCommonDir?: string }

/** The bot's conversation holds outside text and what it read in `folders`
 *  (wakeTaint.ts conversationHoldsBoth). A folder read since the yes is a new
 *  question. `repoIn`: the connected folder the task's repository is or lies in. */
export function leaveReason(a: { bot: { name: string }; folders: readonly string[]; remembered?: boolean; repoIn?: string; tool?: WorkerWords['tool'] }): AskReason {
  const folders = [...a.folders].sort();
  // As the bot's settings show them.
  const shown = (f: string): string => homeShortPath(f, os.homedir());
  const { what, title, code } = LEAVE_WORDS[a.tool ?? 'fanout_start'];
  return {
    items: [{ kind: 'leave', id: JSON.stringify(folders) }],
    subject: `${what} from a conversation that read both outside text and their connected folders`,
    title: title(a.bot.name),
    notice: { code, args: { bot: a.bot.name } },
    keys: [],
    above: [...(a.repoIn ? [{ code: 'repoIn' as const, folder: shown(a.repoIn) }] : []), { code: 'both', names: folders.filter((f) => f !== UNKNOWN_FOLDER).map(shown), ...(a.remembered ? { remembered: true as const } : {}) }],
    closedNow: () => null,
  };
}

/** A message of the bot's adds files to what a task may change, and the owner
 *  read that task's list on a card (taskFiles.ts). */
export function filesReason(a: { bot: { name: string }; files: readonly string[] }): AskReason {
  return {
    items: [{ kind: 'files', id: JSON.stringify(a.files) }],
    subject: 'a message that adds to the files a task may change, when they read its list on a card',
    title: `Let ${a.bot.name} add files to what this task may change?`,
    notice: { code: 'files.ask', args: { bot: a.bot.name } },
    keys: [],
    above: [{ code: 'addsFiles', names: a.files.map(shownPath) }],
    closedNow: () => null,
  };
}

/** Several reasons to ask about one start: one question, whose yes is for all
 *  of them. The first gives the title; a line two of them bring stands once;
 *  it ends when any of them has no answer any more. */
export function joinReasons(first: AskReason, ...more: readonly AskReason[]): AskReason {
  const all = [first, ...more];
  const also = [...new Set(all.flatMap((r) => r.also ?? []))];
  const above = new Map(all.flatMap((r) => r.above).map((l) => [l.code, l]));
  return {
    ...first,
    items: all.flatMap((r) => r.items),
    subject: all.map((r) => r.subject).join(' and '),
    keys: all.flatMap((r) => r.keys),
    ...(also.length > 0 ? { also } : {}),
    // What the folders' line says of outside text is not said twice.
    above: [...above.values()].filter((l) => l.code !== 'outside' || !above.has('both')),
    closedNow: () => {
      for (const r of all) {
        const closed = r.closedNow();
        if (closed) return closed;
      }
      return null;
    },
  };
}

/** Where a connection leads: its address, or the program it runs. Pure. */
export function connectorAddress(c: Pick<Connector, 'remote' | 'stdio'>): string {
  return c.remote?.url ?? [c.stdio?.command ?? '', ...(c.stdio?.args ?? [])].join(' ').trim();
}

interface OpenAsk extends KeyAskInput { fingerprint: string }

interface AskRecord { tool?: WorkerWords['tool']; requestId: string; cardId: string; botId: string; workspaceId: string; threadId: ThreadId; subject: string; keys: string[]; titles: string[]; tainted: boolean; at: number }

export interface KeyAskPorts {
  /** `<wmuxDir>/factory/key-asks.json` */
  file: string;
  approvals: () => Pick<ApprovalService, 'askKeyUse' | 'withdraw' | 'lapsedKeyUse'> | null;
  store: () => Pick<SecretStore, 'accessRefusal'> | null;
  uses: () => Pick<SecretUseLog, 'notAllowed'> | null;
  /** The bot's connections as the library has them now. */
  connectors: (botId: string) => readonly Connector[];
  /** The bot as it is now, for words to its workers. */
  bot?: (botId: string) => { binding: BotBinding; name: string } | null;
  /** Keep the request for a worker slot and wake the bot with it. False: not kept. */
  hold: (input: HeldFanoutRequest & { botId: string; workspaceId: string; allowedAt: number }) => boolean;
  notice: (n: BotNoticeInput) => void;
  now?: () => number;
  log?: (line: string) => void;
}

const CLOSED_WORDS: Readonly<Record<KeyUseClosed, string>> = {
  locked: 'the owner locked all keys. Do not start it again until the owner unlocks them',
  key: 'a key it names was removed, or is no longer yours to use. Tell the owner if the work still needs it',
  not_asked: 'the owner no longer wants to be asked about that key. When the work is still wanted, go on now with fanout_start',
  changed: 'a connection it names changed since. When the work is still wanted, ask again with fanout_start: the owner gets a new card',
  restart: 'wmux was started again before the owner answered. When the work is still wanted, ask again with fanout_start: the owner gets a new card',
  time: 'the owner did not answer in time. Do not ask again unless the work is still wanted',
  stopped: 'the owner stopped your work',
};

export class KeyAsks {
  private readonly open = new Map<string, OpenAsk>();
  private records: AskRecord[] = [];
  private readonly now: () => number;

  constructor(private readonly ports: KeyAskPorts) {
    this.now = ports.now ?? Date.now;
  }

  /** The owner's unused yes to exactly this fan-out, or null. */
  permitFor(a: KeyAskInput): string | null {
    return findKeyPermit(a.bot.botId, fingerprintOf(a));
  }

  /** Words of the bot to a worker of its: null, they go as they are; `permit`,
   *  the owner's yes to exactly these, to be taken when they go; `why`, they do
   *  not go now (the owner is asked). `adds`: they add files only with a yes. */
  words(botId: string, w: WorkerWords, task: WordsTask, adds?: AddsFiles): { permit: string } | { why: string } | null {
    const ownRepo = ownRepoOfTask(botId, task);
    const refused = routineHoldsBoth(botId, ownRepo);
    if (refused) return { why: refused };
    const both = conversationHoldsBoth(botId, ownRepo);
    if (!both && !adds) return null;
    const bot = this.ports.bot?.(botId) ?? null;
    if (!bot) return both ? { why: 'wmux cannot ask the owner about these words now' } : null;
    const from = foldersOfWords(botId) ?? (both ? [UNKNOWN_FOLDER] : null);
    const files = adds ? filesReason({ bot, files: adds.files }) : null;
    const leave = both ? leaveReason({ bot, folders: both.folders, remembered: conversationRemembers(botId), tool: w.tool }) : null;
    const reason = leave && files ? joinReasons(leave, files) : leave ?? files;
    if (!reason) return null;
    const a: KeyAskInput = {
      bot: bot.binding, words: w, ...(from ? { from } : {}), connectors: [],
      reason,
      request: { args: { titles: [task.title], preset: task.preset ?? '' }, tainted: both !== null || adds?.taskTainted !== false, guest: false },
      ...(task.repoKey ? { repo: task.repoKey } : {}),
      tasks: [{ title: task.title, text: w.text.trim() }],
    };
    // A yes to these very words on the files' card stands, also when its
    // notice (a task started from outside text) made the conversation hold both.
    const permit = this.permitFor(a) ?? (leave && files ? this.permitFor({ ...a, reason: files }) : null);
    if (permit) return { permit };
    if (both) return { why: this.ask(a) };
    return adds?.clean ? { why: `${this.ask(a)}. Without its "${ADD_FILES_PREFIX.trim()}" line a message goes at once` } : null;
  }

  /** Put the question to the owner. What the bot is told: its fan-out did
   *  not start, and what happens next. */
  ask(a: KeyAskInput): string {
    const { reason } = a;
    const args = a.request.args;
    if (!a.words && !sanitizeHeldFanoutArgs(args)) {
      return `the owner is asked before ${reason.subject}, and these task texts are too long to show them whole: keep the arguments under ${Math.floor(HELD_ARGS_MAX_BYTES / 1024)} KB together: shorten them or split the work into several tasks`;
    }
    const said = a.words ?? args;
    if (JSON.stringify(redactStoredSecretsDeep(said)) !== JSON.stringify(said)) {
      return `the owner is asked before ${reason.subject} and reads the task's text: take the stored key's value out of it (the worker has it in its environment)`;
    }
    if (hasHiddenText(JSON.stringify(said)) || a.tasks.some((t) => hasHiddenText(t.text) || hasHiddenText(t.title))) {
      return `the owner is asked before ${reason.subject} and reads the task's text, which holds invisible characters: write it again without them`;
    }
    const approvals = this.ports.approvals();
    if (!approvals) return 'approvals are not running yet, so the owner cannot be asked';
    const fingerprint = fingerprintOf(a);
    const keyUse: ApprovalKeyUse = {
      subject: reason.subject,
      keys: [...reason.keys],
      ...(reason.also ? { also: [...reason.also] } : {}),
      above: [...reason.above],
      connections: a.connectors.map((c) => ({ name: c.name, address: connectorAddress(c) })),
      tasks: a.tasks.map((t) => ({ ...t })),
      ...(a.words ? { tool: a.words.tool } : {}),
      preset: args.preset?.trim() || (a.words ? '' : 'default'),
      ...(a.repo ? { repo: a.repo } : {}),
      ...(args.thread_id ? { thread: args.thread_id } : {}),
      ...(args.checkout ? { checkout: args.checkout.fetch_ref ? `${args.checkout.fetch_ref} (${args.checkout.sha})` : args.checkout.sha } : {}),
    };
    const r = approvals.askKeyUse(a.bot, { keyUse, payloadHash: fingerprint, title: reason.title, notice: reason.notice });
    if (!r.ok) return r.message;
    if (r.duplicate) {
      // The same tasks, asked for another work item since: the wake after the
      // yes carries the latest.
      const open = this.open.get(r.request.requestId);
      if (open && !a.words) open.request = { ...open.request, args };
      return `the owner has the card for exactly this already (${reason.subject}). Nothing started. End the turn: you are woken once they answer`;
    }
    // Told of the answer where it asked.
    this.open.set(r.request.requestId, { ...a, fingerprint, ...(a.words ? { request: { ...a.request, threadId: r.request.threadId } } : {}) });
    this.records = [...this.records, {
      ...(a.words ? { tool: a.words.tool } : {}),
      requestId: r.request.requestId, cardId: r.request.cardId ?? '', botId: a.bot.botId, workspaceId: a.bot.workspaceId, threadId: r.request.threadId,
      subject: reason.subject, keys: reason.keys.map((k) => k.name), titles: a.tasks.map((t) => t.title), tainted: r.request.tainted || a.request.tainted, at: this.now(),
    }];
    if (!this.save()) {
      // A card that a restart could not close is not shown.
      approvals.withdraw(r.request.requestId, { closed: 'stopped' });
      return 'the question to the owner could not be stored, so nothing started';
    }
    if (a.words) return `not sent yet: the owner is asked before ${reason.subject}, and now has a card with these words. End the turn: you are told once they answer. Other words are another question`;
    return `not started yet: the owner is asked before ${reason.subject}, and now has a card with the whole task. End the turn: once they allow it you are woken with these arguments to start it. Do not start it another way`;
  }

  /** Allow was pressed on the card. */
  approve(r: Pick<StoredApproval, 'requestId' | 'payloadHash'>): { ok: true; held: boolean } | { ok: false; why: string; closed: KeyUseClosed } {
    const a = this.open.get(r.requestId);
    if (!a) return { ok: false, why: 'wmux was started again since: the bot asks again', closed: 'restart' };
    const closed = this.closedNow(a);
    if (closed) return { ok: false, why: closed === 'changed' ? 'a connection of this task changed since the card was written: the bot asks again' : 'the key cannot be used now', closed };
    grantKeyPermit({ botId: a.bot.botId, items: a.reason.items, fingerprint: a.fingerprint, connections: a.connectors });
    this.forget(r.requestId);
    let held = false;
    if (a.words) {
      // The conversation that hears of it may be another one (a new one, a
      // routine's own): it gets the words, and where they come from.
      // A notice that carries them counts as outside text, and a task started
      // from clean input takes no message from such a turn: from a clean one
      // they are named, not repeated.
      const inline = a.request.tainted && Buffer.byteLength(JSON.stringify(a.words.text)) <= NOTICE_WORDS_BYTES;
      this.tell(a, r.requestId, 'allowed', `The owner allowed your words to the worker of ${titles(a.tasks.map((t) => t.title))}, once.`,
        `Send them now with ${a.words.tool}, task ${a.words.taskId}, and exactly ${inline ? 'the text below' : 'the text you gave before'}; other words are a new question to them.`,
        { ...(inline ? { detail: a.words.text.trim() } : {}), taskId: a.words.taskId, ...(a.from ? { readFolders: foldersInNotice(a.from) } : {}) });
      return { ok: true, held: true };
    }
    try {
      held = this.ports.hold({ ...a.request, botId: a.bot.botId, workspaceId: a.bot.workspaceId, allowedAt: this.now() });
    } catch (err) {
      this.log(`[factory] an allowed fan-out of bot ${a.bot.botId} was not kept: ${String(err)}`);
    }
    if (!held) {
      this.tell(a, r.requestId, 'allowed', `The owner allowed ${a.reason.subject} for ${titles(a.tasks.map((t) => t.title))}.`, 'Start it now with fanout_start and exactly the arguments you sent before; other arguments are a new question.');
    }
    return { ok: true, held };
  }

  /** A question ended without a yes. `gone`: its bot was deleted. */
  ended(r: Pick<StoredApproval, 'requestId' | 'botId' | 'workspaceId' | 'threadId' | 'tainted' | 'keyUse'>, how: 'denied' | 'gone' | KeyUseClosed): void {
    // The notice names the task: marked as its words are, not only as the wake was.
    const tainted = r.tainted || this.records.find((k) => k.requestId === r.requestId)?.tainted === true;
    this.forget(r.requestId);
    const keys = (r.keyUse?.keys ?? []).map((k) => k.name);
    const names = (r.keyUse?.tasks ?? []).map((t) => t.title);
    const subject = r.keyUse?.subject ?? '';
    if (keys.length > 0) this.ports.uses()?.notAllowed({ botId: r.botId, items: keys, titles: names, outcome: how === 'denied' ? 'refused' : 'lapsed' });
    if (how === 'gone' || how === 'stopped') return;
    const at = { bot: { botId: r.botId, workspaceId: r.workspaceId }, threadId: r.threadId, tainted };
    if (how === 'denied') this.tell(at, r.requestId, how, `The owner did not allow ${subject} for ${titles(names)}.`, 'It did not go out. Do not ask again, also not in other words, unless the owner brings it up. Go on without it, or say what cannot be done without it: you can still answer the owner in the chat.');
    else this.tell(at, r.requestId, how, `The question about ${subject} for ${titles(names)} was closed.`, `It did not go out: ${CLOSED_WORDS[how].replaceAll('fanout_start', r.keyUse?.tool ?? 'fanout_start')}.`);
  }

  /** The keys, their rules or the lock changed: a question that can no
   *  longer be answered closes, and a permit for a key that is gone ends. */
  sync(): void {
    const store = this.ports.store();
    // Judged with no bot: which bot may use a key is asked again at its release.
    // A connection that is not as the owner read it ends the yes for good, also
    // when it is changed back.
    dropKeyPermits((p) => {
      if (p.names.length > 0 && (!store || store.accessRefusal({ names: p.names }) !== null)) return true;
      if (p.connections.size === 0) return false;
      const now = new Set(this.ports.connectors(p.botId).map(connectionDigest));
      return [...p.connections].some((d) => !now.has(d));
    });
    for (const [id, a] of [...this.open]) {
      const closed = this.closedNow(a);
      if (closed) this.ports.approvals()?.withdraw(id, { closed });
    }
  }

  /** The owner stopped the bot's work: nothing it asked for starts later. */
  botStopped(botId: string): void {
    dropKeyPermits((p) => p.botId === botId);
    for (const [id, a] of [...this.open]) if (a.bot.botId === botId) this.ports.approvals()?.withdraw(id, { closed: 'stopped' });
  }

  /** After a start: the cards the last run left open close, and their bots
   *  are told. */
  start(): void {
    let raw: { version?: unknown; asks?: unknown } | null = null;
    try {
      raw = fs.existsSync(this.ports.file) ? atomicReadJSONSync(this.ports.file) : null;
    } catch (err) {
      this.log(`[factory] ${KEY_ASKS_FILENAME} not read: ${String(err)}`);
    }
    const left = (Array.isArray(raw?.asks) ? raw.asks : []).map(parseRecord).filter((r): r is AskRecord => r !== null);
    for (const r of left) {
      const keyUse: ApprovalKeyUse = { ...(r.tool ? { tool: r.tool } : {}), subject: r.subject, above: [], keys: r.keys.map((name) => ({ name })), connections: [], preset: '', tasks: r.titles.map((title) => ({ title, text: '' })), closed: 'restart' };
      this.ports.approvals()?.lapsedKeyUse({ ...r, keyUse });
      this.ended({ ...r, keyUse }, 'restart');
    }
    if (left.length > 0) this.save();
  }

  /** Why the question can no longer be answered, or null. */
  private closedNow(a: OpenAsk): KeyUseClosed | null {
    const closed = a.reason.closedNow();
    if (closed) return closed;
    const library = this.ports.connectors(a.bot.botId);
    const connectors = a.connectors.map((c) => library.find((x) => x.name === c.name));
    if (connectors.some((c) => !c)) return 'changed';
    return keyAskFingerprint({ botId: a.bot.botId, args: a.request.args, items: a.reason.items, connectors: connectors as Connector[], ...(a.words ? { words: a.words } : {}) }) === a.fingerprint ? null : 'changed';
  }

  private tell(at: { bot: Pick<BotBinding, 'botId' | 'workspaceId'>; threadId?: ThreadId; request?: HeldFanoutRequest; tainted?: boolean }, requestId: string, how: string, title: string, body: string, more: Pick<BotNoticeInput, 'detail' | 'taskId' | 'readFolders'> = {}): void {
    const threadId = at.threadId ?? at.request?.threadId;
    this.ports.notice({
      botId: at.bot.botId, workspaceId: at.bot.workspaceId, key: `approval:${requestId}:${how}`, topic: 'approval.decided', title, body,
      ...more,
      ...(threadId ? { threadId } : {}),
      ...((at.tainted ?? at.request?.tainted) ? { tainted: true } : {}),
    });
  }

  private forget(requestId: string): void {
    this.open.delete(requestId);
    const before = this.records.length;
    this.records = this.records.filter((r) => r.requestId !== requestId);
    if (this.records.length !== before) this.save();
  }

  private save(): boolean {
    try {
      fs.mkdirSync(path.dirname(this.ports.file), { recursive: true });
      atomicWriteJSONSync(this.ports.file, { version: 1, asks: this.records });
      return true;
    } catch (err) {
      this.log(`[factory] ${KEY_ASKS_FILENAME} not written: ${String(err)}`);
      return false;
    }
  }

  private log(line: string): void {
    (this.ports.log ?? ((l: string) => console.warn(l)))(line);
  }
}

function fingerprintOf(a: KeyAskInput): string {
  return keyAskFingerprint({ connectors: a.connectors, items: a.reason.items, botId: a.bot.botId, args: a.request.args, ...(a.words ? { words: a.words } : {}) });
}

/** All of them, or none when they do not fit: known as read, not which. */
function foldersInNotice(folders: readonly string[]): string[] {
  return Buffer.byteLength(JSON.stringify(folders)) <= NOTICE_FOLDERS_BYTES ? [...folders] : [];
}

function titles(list: readonly string[]): string {
  return list.map((t) => `"${t.replace(/\s+/g, ' ')}"`).join(', ');
}

function parseRecord(raw: unknown): AskRecord | null {
  const r = raw as AskRecord | null;
  // The subject names every key asked about: as long as ask() can make it.
  const text = (v: unknown, max = 300): v is string => typeof v === 'string' && v.length <= max;
  if (!r || typeof r !== 'object' || ![r.requestId, r.cardId, r.botId, r.workspaceId].every((v) => text(v) && v.length > 0)) return null;
  const threadId = parseThreadId(r.threadId);
  if (!threadId || !text(r.subject, SUBJECT_MAX) || !Array.isArray(r.keys) || !r.keys.every((k) => text(k)) || !Array.isArray(r.titles) || !r.titles.every((t) => text(t, SUBJECT_MAX)) || !Number.isSafeInteger(r.at)) return null;
  return { ...(r.tool === 'worker_message' || r.tool === 'worker_resume' ? { tool: r.tool } : {}), requestId: r.requestId, cardId: r.cardId, botId: r.botId, workspaceId: r.workspaceId, threadId, subject: r.subject, keys: r.keys, titles: r.titles, tainted: r.tainted !== false, at: r.at };
}

let current: KeyAsks | null = null;

export function getKeyAsks(): KeyAsks | null {
  return current;
}

export function setKeyAsks(next: KeyAsks | null): void {
  current = next;
}

/** KeyAsks.words where the questions run; where they do not, words that would
 *  need one do not go (those that only add files go, and add none). */
export function askWorkerWords(botId: string, w: WorkerWords, task: WordsTask, adds?: AddsFiles): { permit: string } | { why: string } | null {
  if (current) return current.words(botId, w, task, adds);
  return conversationHoldsBoth(botId, ownRepoOfTask(botId, task)) ? { why: 'wmux cannot ask the owner about these words now' } : null;
}
