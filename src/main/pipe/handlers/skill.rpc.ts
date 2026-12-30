// skill.* — a bot's own skills (shared/botSkill.ts BOT_SKILL_RPC), and the
// owner's view of them (BOT_SKILL_IPC), registered as the `skills` factory
// module (main/factory/factoryHost.ts).
//
// Who may call what (the handler is the gate):
//   skill.propose  a bot, for itself only (the binding names it), during a
//                  wake: the store checks the proposal, the approval store
//                  posts its `skill` card with the diff, and only then is
//                  the proposed version written. A proposal that gets no
//                  card writes nothing. From a conversation that took in
//                  outside text only a new skill the owner's own message
//                  asked for (their stored card, factory/ownerAsked.ts) is
//                  proposed, on an owner-asked card that shows it whole
//                  (approvals.ts proposeOwnerAsked).
//   skill.read     a bot: one of its own approved skills, or the list of
//                  them (no name). Reading a skill's body records its use.
//   IPC list / view / archive   the main window only.
// Anyone else is refused. Before the module started every method answers
// `not_started`.
//
// The approval store reaches the skills through skillApprovalHost: the
// owner's Approve moves the proposal on the card into place, Deny (or a card
// left unanswered) archives it. A worker a bot starts gets the approved
// skills through installBotSkillsInWorktree (worktask/FanOutService).

import { BOT_IMPORT_APP_NAMES } from '../../../shared/botImportApps';
import path from 'node:path';
import { app, ipcMain, type BrowserWindow } from 'electron';
import { BOT_EVENT, isOwnHermesEngine, type BotEventPayload, type BotProfile } from '../../../shared/bot';
import { dmThreadId, type ThreadId } from '../../../shared/room';
import type { RoomWriter } from '../../factory/roomWriter';
import { BOT_SKILL_IPC, BOT_SKILL_RPC, SKILL_WINDOW_LIMITS, type SkillOfferResult, type SkillWindowView } from '../../../shared/botSkill';
import type { RpcContext } from '../../../shared/rpc';
import { registerFactoryRpcModule, type FactoryHostDeps, type FactoryModuleHandle, type FactoryRouter } from '../../factory/factoryHost';
import { BotSkillStore, getBotSkillStore, installWorkerSkills, setBotSkillStore, type SkillFiles } from '../../factory/botSkills';
import { descriptionReadsAsWritten } from '../../factory/skillFrontmatter';
import { getSkillReviews, setSkillReviews, EarlierSkillStore, SkillOriginStore, SkillReviewStore, SkillWindowTokens, noteSkillOrigin, type SkillOrigin, type SkillReview } from '../../factory/skillReviews';
import { SkillLibrary } from '../../factory/skillLibrary';
import { registerSkillLibraryIpc } from '../../ipc/handlers/skillLibrary.handler';
import { decideSkillWindow, isReadyMade, openSkillWindow, type SkillWindowDeps } from '../../factory/skillWindow';
import { bundledSkill, getApprovalService, type ApprovalService, type ApprovalSkillHost, type ImportOrigin } from '../../factory/approvals';
import { TAINTED_CONVERSATION_SAVES_NOTHING, conversationSignedIn, conversationTainted, maybeSignedInNoted, noteMarkRefusal, savesHeldBy } from '../../factory/conversationMarks';
import { sameRequestBefore } from '../../factory/earlierRuns';
import { cutPages } from '../../factory/webAddresses';
import { runningOwnerCardProof, runningOwnerWords, type OwnerCardProof } from '../../factory/ownerAsked';
import { guestOfRunningWake, runningWakeTainted, type GuestProvenance } from '../../factory/wakeTaint';
import type { BotBinding } from '../../../shared/bot';
import { isMainWindowSender } from '../../ipc/mainWindowSender';
import { botRecipe } from '../../../shared/botRecipes';
import { BOT_TEMPLATE_SKILLS } from '../../../shared/botTemplateSkills';
import { everydaySkillText, isEverydaySkill } from '../../../shared/botEverydaySkills';
import { isUiLocale, readUiLocale } from '../../quit/quitAndStopCopy';

type Refusal = { ok: false; code: 'not_bot' | 'not_started' | 'invalid' | 'not_authorized' | 'write_failed' | 'too_many' | 'too_large' | 'not_pending'; message: string };

function refuse(code: Refusal['code'], message: string): Refusal {
  return { ok: false, code, message };
}

function obj(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
}

const NOT_STARTED = refuse('not_started', 'skills are not running yet');

export interface SkillHandlerDeps {
  store: () => BotSkillStore | null;
  approvals: () => Pick<ApprovalService, 'proposeSkill' | 'longSkillAsk' | 'proposeOwnerAsked' | 'longSkillOwnerAsked' | 'withdraw' | 'get'> | null;
  /** Skills too long for a card, for the owner's window, and the notice that
   *  leads there. Missing: such a proposal is refused. */
  reviews?: () => SkillReviewStore | null;
  noteLong?: (workspaceId: string, threadId: ThreadId, r: { id: string; botId: string; name: string; version: string }) => Promise<string | null>;
  /** The versions before the current ones, and the owner's window. */
  earlier?: () => Pick<EarlierSkillStore, 'info'> | null;
  window?: () => Promise<SkillWindowDeps | null>;
  emit: (payload: BotEventPayload) => void;
  /** The owner archived a skill: one system card in the bot's conversation.
   *  Best effort. */
  noteArchived?: (botId: string, name: string) => void;
  /** The owner offers an everyday skill to a bot (offerEverydaySkill). */
  offer?: (p: { botId?: unknown; name?: unknown; locale?: unknown }) => Promise<SkillOfferResult>;
  /** Whether the bot's live conversation took in outside text (none: yes).
   *  Missing: conversationMarks.ts. */
  conversationTainted?: (botId: string) => boolean;
  /** For an owner-asked skill: whether the conversation holds data from a
   *  signed-in task, the running wake's guest provenance and whether it came
   *  from outside text, and the owner's card it runs on. Missing:
   *  conversationMarks.ts, wakeTaint.ts, ownerAsked.ts. */
  conversationSignedIn?: (botId: string) => boolean;
  guestWake?: (botId: string) => GuestProvenance;
  wakeTainted?: (botId: string) => boolean;
  ownerCard?: (botId: string) => OwnerCardProof | null;
  /** What the owner themselves wrote in that message ('': a suggestion of
   *  the bot's they sent on). Missing: ownerAsked.ts. */
  ownerWords?: (botId: string) => string;
  /** The pages it read only the start of. Missing: webAddresses.ts. */
  cutPages?: (botId: string) => string[];
}

/** What a bot is told when its skill waits on an owner-asked card. */
export const SKILL_PENDING = 'Waiting for the owner: this conversation has read outside text or may hold something from a signed-in app, so the skill is on an approval card that shows it whole, and only their Approve loads it. Tell them it is there.';

/** The same for one too long for a card. */
export const SKILL_PENDING_LONG = 'Waiting for the owner: this conversation has read outside text or may hold something from a signed-in app, and the skill is long, so they read it whole in a window of its own; a notice in the chat leads there, and only their Approve loads it. Tell them it is there.';

/** Why a long one from such a conversation is not taken. */
const SKILL_OUTSIDE_TOO_LONG = `a skill from a conversation that has read outside text or may hold something from a signed-in app is at most ${SKILL_WINDOW_LIMITS.OUTSIDE_BYTES_MAX / 1024} KB, its references included, since the owner reads all of it before they approve; keep what the work needs in one skill, or tell the owner that it does not fit`;

/** Why an approved skill is not updated from such a conversation. */
export const SKILL_CHANGE_REFUSED = 'this conversation has taken in outside text or may hold something from a signed-in app, so it changes no skill you have, even on the owner\'s words (it may only propose a new one for the owner to approve); ask the owner to start a new conversation with you (New conversation, on your profile in the Bots page) and to ask for it again there';

/** Why another proposal of that name, not asked for here, is left waiting. */
const SKILL_NAME_WAITS = 'another proposal of this skill already waits for the owner; give this one another name, or tell the owner to answer that card first';

const SKILL_ONE_PER_MESSAGE = 'skill_propose: one skill per owner message, and one waits already; tell the owner what else you would save';
const SKILL_NOT_TOLD = 'the owner could not be told of the skill; propose it again';
const SKILL_ANSWERED = 'skill_propose: the skill of this message was answered or replaced already; do not ask again unless the owner says so';

/** The card shows SKILL.md as written, so its description reads as it loads. */
const SKILL_DESCRIPTION_REFUSED = 'write the description on its own line as plain words, with no escapes, so the owner\'s card shows it as it loads';

/** The card an Archive posts in the bot's conversation thread: worded from
 *  its notice code (`skill.archived`) in the reader's language. */
export function postSkillArchivedCard(writer: Pick<RoomWriter, 'append'> | null, workspaceId: string, threadId: ThreadId, name: string): boolean {
  if (!writer) return false;
  const card = writer.append({
    workspaceId,
    threadId,
    kind: 'fact',
    actor: { kind: 'system' },
    title: `Skill archived: ${name}`,
    body: 'It no longer loads for this bot or its workers; the bot\'s next wake says not to apply it.',
    notice: { code: 'skill.archived', args: { skill: name } },
  });
  return !!card;
}

export function registerSkillHandlers(router: Pick<FactoryRouter, 'register'>, deps: SkillHandlerDeps): void {
  router.register(BOT_SKILL_RPC.propose, async (raw, ctx?: RpcContext) => {
    if (!ctx?.bot) return refuse('not_bot', 'a bot proposes its own skills');
    const store = deps.store();
    const approvals = deps.approvals();
    if (!store || !approvals) return NOT_STARTED;
    const bot = ctx.bot;
    const p = obj(raw);
    // A skill loads in every later wake and in the bot's workers: from a
    // conversation that took in outside text or may hold something from a
    // signed-in app only the owner's own message there may have a new one
    // proposed, on their card.
    if (savesHeldBy(bot.botId, deps.conversationTainted ?? conversationTainted)) return proposeOwnerAskedSkill(bot, store, approvals, p, deps);
    const before = sameRequestBefore(bot.botId, 'skill');
    if (before) return refuse('not_authorized', `skill_propose: ${before}`);
    const prep = store.prepareProposal(bot.botId, { name: p.name, content: p.content, references: p.references, reason: p.reason });
    if (!prep.ok) return prep.code === 'too_large' ? proposeLongSkill(bot, store, approvals, p, deps, prep) : prep;
    // The same proposal with its card still open: that one.
    if (prep.duplicate && prep.approvalId && approvals.get(prep.approvalId)?.state === 'pending') {
      return { ok: true, duplicate: true, skill: prep.skill, approvalId: prep.approvalId, message: 'This proposal already waits for the owner.' };
    }
    // The card first: a refused one writes nothing, so a proposal already
    // waiting keeps its files and its card.
    const req = approvals.proposeSkill(bot, {
      name: prep.skill.name, hash: prep.hash, version: prep.version, update: prep.update, diff: prep.diff,
      reason: typeof p.reason === 'string' ? p.reason : '',
    });
    if (!req.ok) return req;
    const res = store.writeProposal(bot.botId, prep);
    if (!res.ok) {
      approvals.withdraw(req.request.requestId);
      return res;
    }
    if (res.replacedApprovalId) approvals.withdraw(res.replacedApprovalId);
    store.attachApproval(bot.botId, res.skill.name, res.hash, req.request.requestId);
    deps.emit({ type: 'skills-changed', botId: bot.botId });
    const skill = store.list(bot.botId).find((s) => s.name === res.skill.name) ?? res.skill;
    return {
      ok: true, skill, approvalId: req.request.requestId,
      message: 'Proposed. The owner\'s approval card shows the change; nothing loads until they approve it.',
    };
  });

  router.register(BOT_SKILL_RPC.read, async (raw, ctx?: RpcContext) => {
    if (!ctx?.bot) return refuse('not_bot', 'a bot reads its own skills');
    const store = deps.store();
    if (!store) return NOT_STARTED;
    const p = obj(raw);
    const res = store.read(ctx.bot.botId, p.name, p.reference);
    // A skill's body read is its use (the profile's last used and stale); a
    // reference or the list is not. A worker's copy is not either: every
    // approved skill is copied into every worker, used or not.
    // The profile re-reads on the event, so its last used and Stale follow.
    // One event per recorded read: a bot reads a skill before work it covers.
    if (res.ok && typeof p.name === 'string' && p.reference === undefined && store.recordUse(ctx.bot.botId, p.name)) {
      try {
        deps.emit({ type: 'skills-changed', botId: ctx.bot.botId });
      } catch {
        /* the profile re-reads on its next event */
      }
    }
    return res;
  });
}

/** skill.propose of a skill too long for a card: it waits for the owner in a
 *  store of its own (skillReviews.ts), and a notice leads them to the window
 *  that shows it whole. `tooLarge` is the answer where there is no window. */
async function proposeLongSkill(
  bot: BotBinding, store: BotSkillStore, approvals: Pick<ApprovalService, 'longSkillAsk' | 'withdraw'>, p: Record<string, unknown>, deps: SkillHandlerDeps, tooLarge: unknown,
): Promise<unknown> {
  const reviews = deps.reviews?.() ?? null;
  if (!reviews || !deps.noteLong) return tooLarge;
  const prep = store.prepareProposal(bot.botId, { name: p.name, content: p.content, references: p.references, reason: p.reason }, { long: true });
  if (!prep.ok) return prep;
  const { name, files } = prep.prepared;
  const ask = approvals.longSkillAsk(bot, { name, version: prep.version, reason: prep.prepared.reason });
  if (!ask.ok) return ask;
  const added = reviews.add({ botId: bot.botId, workspaceId: bot.workspaceId, threadId: ask.threadId, wakeId: ask.wakeId, name, hash: prep.hash, version: prep.version, description: prep.description, reason: ask.reason, files });
  if (!added.ok) return added;
  const message = 'It is long, so the owner reads it in a window of its own; a notice in the chat leads there. Nothing loads until they approve it.';
  const told = await tellOfLong(reviews, added.review, deps);
  if (added.duplicate && told) return { ok: true, duplicate: true, pending: true, message };
  if (!told) {
    reviews.settle(added.review.id, 'expired');
    return refuse('write_failed', SKILL_NOT_TOLD);
  }
  // The owner knows of this one: what waited of that name ends.
  reviews.replaced(bot.botId, name, added.review.id);
  const card = store.waitingProposals().find((w) => w.botId === bot.botId && w.name === name);
  if (card && store.deny(card.botId, name, card.hash).ok) approvals.withdraw(card.approvalId);
  deps.emit({ type: 'skills-changed', botId: bot.botId });
  return { ok: true, pending: true, message };
}

/** The line in the chat that leads to a waiting long proposal: there already,
 *  or posted now and kept with it, so that it is closed when the proposal
 *  ends. False when the owner was not told; no line is left behind then. */
async function tellOfLong(reviews: SkillReviewStore, r: SkillReview, deps: Pick<SkillHandlerDeps, 'noteLong'>): Promise<boolean> {
  if (r.cardId) return true;
  const line = await deps.noteLong?.(r.workspaceId, r.threadId, r).catch(() => null);
  const now = reviews.open(r.id);
  // The same proposal, made twice at once, may have been told by the other call.
  if (!line) return !!now?.cardId;
  if (now && !now.cardId && reviews.noted(r.id, line)) return true;
  closeSkillLine({ ...r, cardId: line });
  return !!now?.cardId;
}

/** The notice of a long proposal, in the bot's conversation thread: worded
 *  from its code (`skill.toRead`) in the reader's language. */
export function postSkillToReadCard(writer: Pick<RoomWriter, 'append'> | null, workspaceId: string, threadId: ThreadId, r: { id: string; botId: string; name: string; version: string }): string | null {
  return writer?.append({
    workspaceId,
    threadId,
    kind: 'fact',
    actor: { kind: 'system' },
    title: `A skill waits for you to read it: ${r.name} ${r.version}`,
    body: 'It is too long for an approval card. Nothing of it loads until you open it, read it and approve it in wmux on this computer.',
    notice: { code: 'skill.toRead', args: { skill: r.name, version: r.version, review: r.id } },
    refs: { botId: r.botId },
    // Open while it waits: it counts under Needs you (shared/botsWork.ts).
    state: 'open',
  })?.id ?? null;
}

/** skill.propose from a conversation that saves nothing by itself: a new skill
 *  the owner's own card asked for goes to their approval card; anything else
 *  is refused as before. The checks and their order are routine.set's
 *  (routine.rpc.ts proposeRoutine). Fails closed. */
function proposeOwnerAskedSkill(
  bot: BotBinding, store: BotSkillStore, approvals: Pick<ApprovalService, 'proposeOwnerAsked' | 'longSkillOwnerAsked' | 'withdraw' | 'get'>, p: Record<string, unknown>, deps: SkillHandlerDeps,
): unknown {
  const refused = refuse('not_authorized', `${TAINTED_CONVERSATION_SAVES_NOTHING}, or ask the owner to write it as a message here: then it goes on a card`);
  // Refused by what the conversation holds (freshRun.ts).
  const heldBack = <R>(answer: R, by: 'tainted' | 'signedIn' | 'maybeSignedIn' = savesHeldBy(bot.botId, deps.conversationTainted ?? conversationTainted) ?? 'tainted'): R => {
    noteMarkRefusal(bot.botId, by);
    return answer;
  };
  try {
    if ((deps.guestWake ?? guestOfRunningWake)(bot.botId) !== false) return refused;
    if ((deps.wakeTainted ?? runningWakeTainted)(bot.botId) !== false) return refused;
    if ((deps.conversationSignedIn ?? conversationSignedIn)(bot.botId) !== false) return heldBack(refused, 'signedIn');
    const proof = (deps.ownerCard ?? runningOwnerCardProof)(bot.botId);
    if (!proof) return heldBack(refused);
    const raw = { name: p.name, content: p.content, references: p.references, reason: p.reason };
    const short = store.prepareProposal(bot.botId, raw);
    // Too long for a card: the window takes it, under the same rules.
    const reviews = deps.noteLong ? deps.reviews?.() ?? null : null;
    const long = !short.ok && short.code === 'too_large' && reviews !== null;
    const prep = long ? store.prepareProposal(bot.botId, raw, { long: true }) : short;
    if (!prep.ok) return prep;
    if (prep.update) return heldBack(refuse('not_authorized', SKILL_CHANGE_REFUSED));
    const files = prep.prepared.files;
    if (!descriptionReadsAsWritten(files.content, prep.description)) return refuse('invalid', SKILL_DESCRIPTION_REFUSED);
    // A proposal waiting from elsewhere (a recipe's, a clean conversation's,
    // another message of the owner's) is not replaced from here.
    const waiting = prep.skill.proposed?.approvalId ? approvals.get(prep.skill.proposed.approvalId) : null;
    if (waiting?.state === 'pending' && waiting.ownerCardId !== proof.cardId) return refuse('not_authorized', SKILL_NAME_WAITS);
    const name = prep.prepared.name;
    // Nor one that waits in the window (skillReviews.ts), which has no card.
    // One skill per owner message, over both ways, answered ones included.
    const had = deps.reviews?.()?.ofOwnerCard(bot.botId, proof.cardId) ?? null;
    if (had?.state === 'waiting' && had.name === name && had.hash === prep.hash && reviews) return tellOfLong(reviews, had, deps).then((told) => (told ? { ok: true, pending: true, duplicate: true, message: SKILL_PENDING_LONG } : refuse('write_failed', SKILL_NOT_TOLD)));
    if (had) return refuse(had.state === 'waiting' ? 'too_many' : 'not_pending', had.state === 'waiting' ? SKILL_ONE_PER_MESSAGE : SKILL_ANSWERED);
    if (deps.reviews?.()?.waits(bot.botId, name)) return refuse('not_authorized', SKILL_NAME_WAITS);
    const partly = (deps.cutPages ?? cutPages)(bot.botId);
    // A suggestion of the bot's that the owner only sent on asks for no skill.
    if (!(deps.ownerWords ?? runningOwnerWords)(bot.botId).trim()) return heldBack(refused);
    if (long) {
      if (waiting?.state === 'pending') return refuse('not_authorized', SKILL_NAME_WAITS);
      const bytes = [files.content, ...files.references.map((x) => x.content)].reduce((n, x) => n + Buffer.byteLength(x, 'utf8'), 0);
      if (bytes > SKILL_WINDOW_LIMITS.OUTSIDE_BYTES_MAX) return refuse('too_large', SKILL_OUTSIDE_TOO_LONG);
      const asked = approvals.longSkillOwnerAsked(bot, { action: 'skill', skill: { name, hash: prep.hash, version: prep.version }, files }, proof);
      return asked.ok ? noteOutsideSkill(bot, reviews as SkillReviewStore, { name, hash: prep.hash, version: prep.version, description: prep.description, files, ...(partly.length > 0 ? { partly } : {}) }, { ...asked, proof }, deps) : asked;
    }
    const asked = approvals.proposeOwnerAsked(bot, { action: 'skill', skill: { name, hash: prep.hash, version: prep.version }, files, ...(partly.length > 0 ? { partly: true } : {}) }, proof);
    if (!asked.ok) return asked;
    const approvalId = asked.request.requestId;
    const pending = { ok: true, pending: true, approvalId, message: SKILL_PENDING };
    // The same skill again while its card waits: already written, and its
    // card is the one it names (else the write below links them).
    if (asked.duplicate && prep.duplicate && prep.approvalId === approvalId) return { ...pending, duplicate: true };
    let failed: unknown;
    try {
      const res = store.writeProposal(bot.botId, prep);
      if (res.ok) {
        if (res.replacedApprovalId && res.replacedApprovalId !== approvalId) approvals.withdraw(res.replacedApprovalId);
        if (!store.attachApproval(bot.botId, name, res.hash, approvalId)) failed = refuse('write_failed', `skill ${name} could not be linked to its card; propose it again`);
      } else failed = res;
    } catch (err) {
      failed = refuse('invalid', `skill ${name} could not be written: ${String(err)}`);
    }
    if (failed) {
      // Not the owner's answer: the same message may ask again.
      if (!approvals.withdraw(approvalId, { unwritten: true })) {
        return refuse('write_failed', `skill ${name} could not be saved, and its card is still open: propose the same skill again, or tell the owner to deny that card`);
      }
      return failed;
    }
    try {
      deps.emit({ type: 'skills-changed', botId: bot.botId });
    } catch {
      /* the profile re-reads on its next event */
    }
    return pending;
  } catch {
    return refused;
  }
}

/** Store an owner-asked skill that is too long for a card, and tell the owner.
 *  It ends no other proposal. */
async function noteOutsideSkill(
  bot: BotBinding, reviews: SkillReviewStore, skill: { name: string; hash: string; version: string; description: string; files: SkillFiles; partly?: string[] },
  at: { threadId: ThreadId; wakeId: string; proof: OwnerCardProof }, deps: SkillHandlerDeps,
): Promise<unknown> {
  const added = reviews.add({ ...skill, botId: bot.botId, workspaceId: bot.workspaceId, threadId: at.threadId, wakeId: at.wakeId, reason: '', origin: 'outside', ...(maybeSignedInNoted(bot.botId) ? { maybeSignedIn: true as const } : {}), ownerCardId: at.proof.cardId, asked: at.proof.excerpt });
  if (!added.ok) return added;
  if (!await tellOfLong(reviews, added.review, deps)) {
    // Not the owner's answer: the same message may ask again.
    reviews.drop(added.review.id);
    return refuse('write_failed', SKILL_NOT_TOLD);
  }
  try {
    deps.emit({ type: 'skills-changed', botId: bot.botId });
  } catch {
    /* the profile re-reads on its next event */
  }
  return { ok: true, pending: true, message: SKILL_PENDING_LONG };
}

/** The skills module's start: a waiting proposal whose card was denied or
 *  expired while the skills were not running (the approval store starts
 *  first and expires lapsed requests then) is shelved, as a Deny would; so
 *  is one whose request the approval store no longer keeps (it prunes only
 *  settled requests, never a pending or an approved one, so that one can
 *  no longer be approved). An approved request is never undone here.
 *  Returns how many. */
export function reconcileSkillProposals(
  store: BotSkillStore | null,
  approvals: Pick<ApprovalService, 'get'> | null,
  emit: (payload: BotEventPayload) => void,
): number {
  if (!store || !approvals) return 0;
  let shelved = 0;
  for (const w of store.waitingProposals()) {
    const r = approvals.get(w.approvalId);
    if (r && (r.action !== 'skill' || r.skill?.hash !== w.hash || r.state === 'pending' || r.state === 'approved')) continue;
    if (!store.deny(w.botId, w.name, w.hash).ok) continue;
    shelved += 1;
    try {
      emit({ type: 'skills-changed', botId: w.botId });
    } catch {
      /* the profile re-reads on its next event */
    }
  }
  return shelved;
}

/** The skills of every bot the directory no longer has are removed (a
 *  running directory only). Returns how many bots. */
export function forgetSkillsOfRemovedBots(store: BotSkillStore | null, bots: { get(botId: string): unknown } | null): number {
  if (!store || !bots) return 0;
  let n = 0;
  for (const botId of store.botIds()) {
    if (!bots.get(botId) && store.removeBot(botId)) n += 1;
  }
  return n;
}

/** What the approval store's `skill` decisions do. */
export function skillApprovalHost(store: () => BotSkillStore | null, emit: (payload: BotEventPayload) => void): ApprovalSkillHost {
  return {
    approve(r) {
      const s = store();
      if (!s) return 'skills are not running';
      if (!r.skill) return 'the request names no skill';
      const res = s.approve(r.botId, r.skill.name, r.skill.hash);
      // Telling the window is best effort: it never changes the outcome.
      try {
        emit({ type: 'skills-changed', botId: r.botId });
      } catch {
        /* the profile re-reads on its next event */
      }
      return res.ok ? null : res.message;
    },
    deny(r) {
      const s = store();
      if (!s || !r.skill) return;
      s.deny(r.botId, r.skill.name, r.skill.hash);
      emit({ type: 'skills-changed', botId: r.botId });
    },
  };
}

/** One skill text wmux ships, offered to a bot: its approval card first, then
 *  the files. `waiting`: the same text already waits on its card. */
function offerBundledSkill(
  store: BotSkillStore,
  approvals: Pick<ApprovalService, 'proposeTemplateSkill' | 'withdraw'>,
  bot: { botId: string; workspaceId: string },
  skill: { name: string; content: string; reason: string },
): { ok: true; waiting?: true } | { ok: false; message: string } {
  const { name } = skill;
  const prep = store.prepareProposal(bot.botId, skill);
  if (!prep.ok) return prep;
  if (prep.duplicate) return { ok: true, waiting: true };
  const req = approvals.proposeTemplateSkill(bot, { name, hash: prep.hash });
  if (!req.ok) return req;
  // A card without its files is withdrawn, whatever stopped the write. The
  // attach only links the card for the profile: Approve and Deny find the
  // proposal by its hash, so a failed attach keeps the card (as
  // skill.propose does).
  try {
    const res = store.writeProposal(bot.botId, prep);
    if (!res.ok) throw new Error(res.message);
    if (!store.attachApproval(bot.botId, res.skill.name, res.hash, req.request.requestId)) {
      console.warn(`[factory] skills: the card of ${name} is not linked on ${bot.botId}'s profile`);
    }
    return { ok: true };
  } catch (err) {
    // A card left open here cannot load anything: Approve finds no
    // proposal with its hash, and the card expires with the others.
    let withdrawn = false;
    try {
      withdrawn = approvals.withdraw(req.request.requestId);
    } catch (e) {
      console.warn(`[factory] skills: the card of ${name} could not be withdrawn: ${String(e)}`);
    }
    if (!withdrawn) console.warn(`[factory] skills: the card of ${name} stays open on ${bot.botId} with no proposal behind it`);
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
}

/** An everyday skill (shared/botEverydaySkills.ts) the owner picked for a bot
 *  in the main window: one approval card in the bot's 1:1, in the app's
 *  language. Takes only a name; the text is wmux's own. One the bot has or
 *  that waits for approval is refused; an archived one
 *  is offered again, as is one whose files changed on disk (it does not load). */
export function offerEverydaySkill(
  deps: { store: () => BotSkillStore | null; approvals: () => Pick<ApprovalService, 'proposeTemplateSkill' | 'withdraw'> | null; bot: (botId: string) => BotProfile | null; locale: () => string; emit: (payload: BotEventPayload) => void },
  p: { botId?: unknown; name?: unknown; locale?: unknown },
): SkillOfferResult {
  const store = deps.store();
  const approvals = deps.approvals();
  if (!store || !approvals) return { ok: false, error: 'skills are not running yet' };
  if (!isEverydaySkill(p.name)) return { ok: false, error: 'not a skill that comes with wmux' };
  const { name } = p;
  const bot = typeof p.botId === 'string' ? deps.bot(p.botId) : null;
  // The owner's own Hermes keeps its own skills.
  if (!bot || isOwnHermesEngine(bot.engine)) return { ok: false, error: 'this bot takes no skills from wmux' };
  const has = store.list(bot.id).find((s) => s.name === name);
  if (has?.proposed) return { ok: false, error: `${name} already waits for your approval` };
  if (has?.state === 'approved' && !has.changed) return { ok: false, error: `the bot already has ${name}` };
  const res = offerBundledSkill(store, approvals, { botId: bot.id, workspaceId: bot.workspaceId }, { name, content: everydaySkillText(name, isUiLocale(p.locale) ? p.locale : deps.locale()), reason: 'The owner picked it from the skills that come with wmux.' });
  if (!res.ok) return { ok: false, error: res.message };
  try {
    deps.emit({ type: 'skills-changed', botId: bot.id });
  } catch {
    /* the profile re-reads on its next event */
  }
  return { ok: true };
}

/** A bot the owner just added from a recipe: each of the recipe's template
 *  skills (shared/botTemplateSkills.ts) offered as a proposal with its own
 *  approval card, in the bot's 1:1. Called only by the main window's Add bot
 *  (factory.handler.ts factoryBotCreateHandler), so the text is always
 *  wmux's own: nothing here takes skill text or names from a caller. A
 *  skill the bot already has, in any state, is left alone, so a second call
 *  offers nothing twice. The card first, then the files, as skill.propose
 *  does. Returns how many were offered; a refusal skips that one skill and
 *  never throws. */
export function offerTemplateSkills(
  deps: { store: () => BotSkillStore | null; approvals: () => Pick<ApprovalService, 'proposeTemplateSkill' | 'withdraw'> | null; emit: (payload: BotEventPayload) => void },
  bot: { botId: string; workspaceId: string },
  recipeId: string | undefined,
): number {
  const recipe = botRecipe(recipeId);
  const store = deps.store();
  const approvals = deps.approvals();
  if (!recipe || recipe.skills.length === 0) return 0;
  if (!store || !approvals) {
    console.warn(`[factory] skills: the template skills of ${recipe.id} were not offered to ${bot.botId}: skills are not running`);
    return 0;
  }
  const has = new Set(store.list(bot.botId).map((s) => s.name));
  let offered = 0;
  for (const name of recipe.skills) {
    if (has.has(name)) continue;
    const res = offerBundledSkill(store, approvals, bot, { name, content: BOT_TEMPLATE_SKILLS[name], reason: 'Comes with the recipe the owner picked.' });
    if (!res.ok) console.warn(`[factory] skills: template skill ${name} not offered to ${bot.botId}: ${res.message}`);
    else if (!res.waiting) offered += 1;
  }
  if (offered > 0) {
    try {
      deps.emit({ type: 'skills-changed', botId: bot.botId });
    } catch {
      /* the profile re-reads on its next event */
    }
  }
  return offered;
}

/** The skills of a bot file the owner added (main/factory/botPackage.ts):
 *  each written as a proposal behind its own tainted approval card naming
 *  the file. Returns how many were offered. */
export function offerImportedSkills(
  deps: { store: () => BotSkillStore | null; approvals: () => Pick<ApprovalService, 'proposeImportedSkill' | 'withdraw'> | null; emit: (payload: BotEventPayload) => void },
  bot: { botId: string; workspaceId: string },
  skills: ReadonlyArray<{ name: string; content: string; references: Array<{ name: string; content: string }> }>,
  from: ImportOrigin,
): number {
  const fileName = 'file' in from ? from.file : `the ${from.app} bot`;
  const store = deps.store();
  const approvals = deps.approvals();
  if (skills.length === 0) return 0;
  if (!store || !approvals) {
    console.warn(`[factory] skills: the skills of ${fileName} were not offered to ${bot.botId}: skills are not running`);
    return 0;
  }
  let offered = 0;
  for (const s of skills) {
    const prep = store.prepareProposal(bot.botId, { name: s.name, content: s.content, references: s.references, reason: 'file' in from ? `Came with the file ${fileName} the owner added.` : `Came from the owner's ${BOT_IMPORT_APP_NAMES[from.app]} bot on this computer.` });
    if (!prep.ok) {
      console.warn(`[factory] skills: imported skill ${s.name} not offered to ${bot.botId}: ${prep.message}`);
      continue;
    }
    if (prep.duplicate) continue;
    const req = approvals.proposeImportedSkill(bot, { name: s.name, hash: prep.hash, version: prep.version, files: prep.prepared.files, from });
    if (!req.ok) {
      console.warn(`[factory] skills: imported skill ${s.name} not offered to ${bot.botId}: ${req.message}`);
      continue;
    }
    try {
      const res = store.writeProposal(bot.botId, prep);
      if (!res.ok) throw new Error(res.message);
      offered += 1;
      if (!store.attachApproval(bot.botId, res.skill.name, res.hash, req.request.requestId)) {
        console.warn(`[factory] skills: the card of imported skill ${s.name} is not linked on ${bot.botId}'s profile`);
      }
    } catch (err) {
      console.warn(`[factory] skills: imported skill ${s.name} not offered to ${bot.botId}: ${String(err)}`);
      try {
        approvals.withdraw(req.request.requestId);
      } catch (e) {
        console.warn(`[factory] skills: the card of ${s.name} could not be withdrawn: ${String(e)}`);
      }
    }
  }
  if (offered > 0) {
    try {
      deps.emit({ type: 'skills-changed', botId: bot.botId });
    } catch {
      /* the profile re-reads on its next event */
    }
  }
  return offered;
}

let approvalHost: ApprovalSkillHost | null = null;

/** The stores beside the skills' own, while the module runs. */
let long: { reviews: SkillReviewStore; earlier: EarlierSkillStore; origins: SkillOriginStore; originOf: (botId: string, name: string, hash: string) => SkillWindowView['origin'] } | null = null;
let library: SkillLibrary | null = null;

/** The host the approval store calls, once the module started. */
export function getSkillApprovalHost(): ApprovalSkillHost | null {
  return approvalHost;
}

/** The owner's list, skill text and Archive, for the main window. Never throws. */
export function registerSkillIpc(getWindow: () => BrowserWindow | null, deps: SkillHandlerDeps): () => void {
  const channels = Object.values(BOT_SKILL_IPC);
  for (const c of channels) ipcMain.removeHandler(c);
  const denied = { ok: false, error: 'only the wmux window may do this' } as const;
  ipcMain.handle(BOT_SKILL_IPC.list, async (e, req: unknown) => {
    if (!isMainWindowSender(e, getWindow())) return denied;
    const store = deps.store();
    if (!store) return { ok: false, error: 'skills are not running yet' };
    const botId = obj(req).botId;
    if (typeof botId !== 'string') return { ok: false, error: 'botId is required' };
    const earlier = new Map((deps.earlier?.()?.info(botId) ?? []).filter((e) => store.held(botId, e.name).hash === e.replacedBy).map((e) => [e.name, { version: e.version, at: e.at }]));
    const skills = store.list(botId).map((s) => (s.state === 'approved' && earlier.has(s.name) ? { ...s, earlier: earlier.get(s.name) } : s));
    return { ok: true, skills, reviews: deps.reviews?.()?.list(botId) ?? [] };
  });
  ipcMain.handle(BOT_SKILL_IPC.view, async (e, req: unknown) => {
    if (!isMainWindowSender(e, getWindow())) return denied;
    const store = deps.store();
    if (!store) return { ok: false, error: 'skills are not running yet' };
    const p = obj(req);
    if (typeof p.botId !== 'string') return { ok: false, error: 'botId is required' };
    try {
      const res = store.viewText(p.botId, p.name);
      return res.ok ? res : { ok: false, error: res.message };
    } catch {
      return { ok: false, error: 'The request failed.' };
    }
  });
  ipcMain.handle(BOT_SKILL_IPC.archive, async (e, req: unknown) => {
    if (!isMainWindowSender(e, getWindow())) return denied;
    const store = deps.store();
    if (!store) return { ok: false, error: 'skills are not running yet' };
    const p = obj(req);
    if (typeof p.botId !== 'string') return { ok: false, error: 'botId is required' };
    try {
      const res = store.archive(p.botId, p.name);
      if (!res.ok) return { ok: false, error: res.message };
      if (res.approvalId) deps.approvals()?.withdraw(res.approvalId);
      try {
        deps.noteArchived?.(p.botId, res.skill.name);
      } catch {
        /* the wake still says it is archived */
      }
      deps.emit({ type: 'skills-changed', botId: p.botId });
      return { ok: true, skill: res.skill };
    } catch {
      return { ok: false, error: 'The request failed.' };
    }
  });
  for (const [channel, run] of [[BOT_SKILL_IPC.windowOpen, openSkillWindow], [BOT_SKILL_IPC.windowDecide, decideSkillWindow]] as const) {
    ipcMain.handle(channel, async (e, req: unknown) => {
      if (!isMainWindowSender(e, getWindow())) return denied;
      const w = await deps.window?.();
      return w ? run(w, req, e.sender.id) : { ok: false, error: 'skills are not running yet' };
    });
  }
  ipcMain.handle(BOT_SKILL_IPC.offer, async (e, req: unknown) => {
    if (!isMainWindowSender(e, getWindow())) return denied;
    try {
      return deps.offer ? await deps.offer(obj(req)) : { ok: false, error: 'skills are not running yet' };
    } catch {
      return { ok: false, error: 'The request failed.' };
    }
  });
  return () => {
    for (const c of channels) ipcMain.removeHandler(c);
  };
}

/** A worker a bot starts: its approved skills, copied into the worktree and
 *  excluded from git. Best effort — a failure is logged and the worker
 *  starts without them. */
export async function installBotSkillsInWorktree(botId: string, worktree: string): Promise<void> {
  const store = getBotSkillStore();
  if (!store) return;
  try {
    const skills = store.approved(botId);
    if (skills.length === 0) return;
    const [{ git }, { excludeLineOnce }] = await Promise.all([import('../../git/git'), import('../../git/infoExclude')]);
    const copied = await installWorkerSkills(skills, worktree, { git, exclude: excludeLineOnce });
    if (copied.length > 0) console.log(`[factory] skills: ${copied.length} copied into ${path.basename(worktree)}`);
  } catch (err) {
    console.warn(`[factory] skills not copied into ${path.basename(worktree)}: ${String(err)}`);
  }
}

/** The chat line of a proposal that ended no longer waits. Best effort. */
function closeSkillLine(r: SkillReview): void {
  if (!r.cardId) return;
  const { workspaceId, cardId } = r;
  void import('../../factory/roomWriter').then(({ getRoomWriter }) => {
    const writer = getRoomWriter();
    if (writer?.get(workspaceId, cardId)?.state === 'open') writer.setState(workspaceId, cardId, 'resolved');
  }).catch((err) => console.warn(`[factory] skill line not closed: ${String(err)}`));
}

/** Where a bot's text of that hash came from: its approval, or the window
 *  that gave it. Undefined: written by the bot, or shipped with wmux. */
function skillOriginOf(origins: SkillOriginStore, botId: string, name: string, hash: string): SkillWindowView['origin'] {
  const o = origins.get(botId, name, hash) ?? recordedOrigin(botId, name, hash) ?? 'unknown';
  return o === 'own' ? undefined : o;
}

/** The same from the records that go after a while; null: none left. */
function recordedOrigin(botId: string, name: string, hash: string): SkillOrigin | null {
  return getSkillReviews()?.originOf(botId, name, hash) ?? getApprovalService()?.skillOrigin(botId, name, hash) ?? null;
}

/** The archive card, in the thread the owner last woke the bot in (its 1:1
 *  otherwise). Best effort: a failure is logged. */
function noteArchivedInRoom(botId: string, name: string): void {
  void (async () => {
    const [{ getRoomWriter }, { getBotDirectory }, { latestOwnerWakeThread }] = await Promise.all([
      import('../../factory/roomWriter'),
      import('../../factory/botStore'),
      import('../../factory/wakeQueue'),
    ]);
    const bot = getBotDirectory()?.get(botId);
    if (!bot) return;
    postSkillArchivedCard(getRoomWriter(), bot.workspaceId, latestOwnerWakeThread(botId) ?? dmThreadId(botId), name);
  })().catch((err) => console.warn(`[factory] skill archive card not posted: ${String(err)}`));
}

export function createSkillModule(deps: Pick<FactoryHostDeps, 'wmuxDir' | 'getMainWindow'>): FactoryModuleHandle {
  let offIpc: (() => void) | null = null;
  let offLibrary: (() => void) | null = null;
  const tokens = new SkillWindowTokens();
  const emit = (payload: BotEventPayload): void => {
    const win = deps.getMainWindow();
    if (win && !win.isDestroyed()) win.webContents.send(BOT_EVENT, payload);
  };
  return {
    start() {
      if (getBotSkillStore()) return;
      try {
        const wmuxDir = deps.wmuxDir();
        const reviews = new SkillReviewStore({ wmuxDir, ended: closeSkillLine });
        const origins = new SkillOriginStore({ wmuxDir });
        const originOf = (botId: string, name: string, hash: string): SkillWindowView['origin'] => skillOriginOf(origins, botId, name, hash);
        const earlier = new EarlierSkillStore({ wmuxDir, originOf });
        setBotSkillStore(new BotSkillStore({ wmuxDir, earlier, approved: noteSkillOrigin(origins, recordedOrigin, (name, hash) => bundledSkill(name, hash) !== null), superseded: (botId, name) => reviews.replaced(botId, name), removed: (botId) => { reviews.removeBot(botId); earlier.removeBot(botId); origins.removeBot(botId); } }));
        long = { reviews, earlier, origins, originOf };
        setSkillReviews(reviews);
        library = new SkillLibrary({ wmuxDir });
      } catch (err) {
        // An unreadable record file: skills stay off rather than guess.
        console.warn(`[factory] skills not started: ${String(err)}`);
        return;
      }
      approvalHost = skillApprovalHost(getBotSkillStore, emit);
      const left = getBotSkillStore()?.shelveLeftovers() ?? 0;
      if (left > 0) console.log(`[factory] skills: ${left} proposal folder(s) left behind shelved`);
      const shelved = reconcileSkillProposals(getBotSkillStore(), getApprovalService(), emit);
      if (shelved > 0) console.log(`[factory] skills: ${shelved} proposal(s) whose card closed while skills were off shelved`);
      const offer = async (p: { botId?: unknown; name?: unknown; locale?: unknown }): Promise<SkillOfferResult> => {
        const { getBotDirectory } = await import('../../factory/botStore');
        return offerEverydaySkill({
          store: getBotSkillStore, approvals: getApprovalService, emit,
          bot: (botId) => getBotDirectory()?.get(botId) ?? null,
          locale: () => readUiLocale(app.getPath('userData'), app.getLocale()),
        }, p);
      };
      const window = async (): Promise<SkillWindowDeps | null> => {
        const store = getBotSkillStore();
        const [{ getBotDirectory }, { noticeBot }, { getFactLog }, { getWakeQueue }, { isGuestWorkspace }] = await Promise.all([
          import('../../factory/botStore'), import('../../factory/botNotices'), import('../../factory/factLog'), import('../../factory/wakeQueue'), import('../../factory/guestWorkspaces'),
        ]);
        const bots = getBotDirectory();
        if (!store || !long || !bots) return null;
        return {
          store, ...long, library: () => library, tokens, bots, guest: (ws) => isGuestWorkspace(ws) !== false,
          withdraw: (approvalId) => void getApprovalService()?.withdraw(approvalId),
          changed: (botId) => emit({ type: 'skills-changed', botId }),
          notice: (n) => void noticeBot({ factLog: getFactLog, wakes: getWakeQueue }, n),
        };
      };
      offIpc = registerSkillIpc(deps.getMainWindow, {
        store: getBotSkillStore, approvals: getApprovalService, emit, noteArchived: noteArchivedInRoom, offer, window,
        reviews: getSkillReviews, earlier: () => long?.earlier ?? null,
      });
      offLibrary = registerSkillLibraryIpc(deps.getMainWindow, {
        library: () => library,
        overview: async () => {
          const store = getBotSkillStore();
          const bots = (await import('../../factory/botStore')).getBotStore()?.list({}) ?? [];
          return store ? bots.filter((b) => !isOwnHermesEngine(b.engine)).map((b) => ({ botId: b.id, name: b.name, skills: store.overview(b.id).map(({ name, version, hash }) => ({ name, version, ...(isReadyMade(name, hash) ? { ready: true as const } : {}) })) })) : [];
        },
      });
      // A bot deleted while its skills' clean-up did not land: they go now.
      void import('../../factory/botStore').then(({ getBotDirectory }) => {
        const dir = getBotDirectory();
        if (dir && long) {
          for (const r of long.reviews.endedLines()) closeSkillLine(r);
          for (const id of long.reviews.botIds()) if (!dir.get(id)) long.reviews.removeBot(id);
          for (const id of long.earlier.botIds()) if (!dir.get(id)) long.earlier.removeBot(id);
          for (const id of long.origins.botIds()) if (!dir.get(id)) long.origins.removeBot(id);
          // Approved before the marks were kept: noted while a record says it.
          for (const id of getBotSkillStore()?.botIds() ?? []) for (const s of getBotSkillStore()?.overview(id) ?? []) {
            const o = long.origins.get(id, s.name, s.hash) ? null : recordedOrigin(id, s.name, s.hash);
            if (o) long.origins.set(id, s.name, s.hash, o);
          }
        }
        const n = forgetSkillsOfRemovedBots(getBotSkillStore(), dir);
        if (n > 0) console.log(`[factory] skills: the skills of ${n} deleted bot(s) removed`);
      }).catch((err) => console.warn(`[factory] skills: deleted bots not checked: ${String(err)}`));
    },
    dispose() {
      offIpc?.();
      offIpc = null;
      offLibrary?.();
      offLibrary = null;
      library = null;
      approvalHost = null;
      long = null;
      setSkillReviews(null);
      setBotSkillStore(null);
    },
  };
}

registerFactoryRpcModule('skills', (router, deps) => {
  const emit = (payload: BotEventPayload): void => {
    const win = deps.getMainWindow();
    if (win && !win.isDestroyed()) win.webContents.send(BOT_EVENT, payload);
  };
  registerSkillHandlers(router, {
    store: getBotSkillStore, approvals: getApprovalService, emit, reviews: getSkillReviews,
    noteLong: async (workspaceId, threadId, r) => postSkillToReadCard((await import('../../factory/roomWriter')).getRoomWriter(), workspaceId, threadId, r),
  });
  return createSkillModule(deps);
});
