// ─── Trigger engine — facts → bot wakes ────────────────────────────────────
//
// Subscribes to the fact log. For each new fact and each enabled bot that can
// see it, the bot's first trigger that matches (kind + filter) enqueues one
// `facts` wake carrying that trigger, batch config included, pinned to the
// fact's room thread; coalescing within the batch window is the wake queue's
// job. The repo watch (./repoWatch.ts)
// starts and stops with it.
//
// Which facts a bot sees (scope), in order:
//   1. a fact a bot produced (actor {kind:'bot', id}) never wakes that bot;
//      a bot in a guest workspace sees only its own workspace's facts, and
//      no other bot sees a guest workspace's (guestWorkspaces.ts);
//   2. a directed fact (handoff.received / handoff.refused / human.message /
//      schedule.fired / bot.notice with ref.botId) is seen by that bot only; a directed
//      human.message and a routine's schedule.fired wake nobody here (their
//      own wake is the one turn);
//   3. a Coordinator-template bot sees the bot-health and correction kinds of every
//      workspace and repo;
//   4. a fact with a repoKey is seen by the bots on that repo only;
//   5. else a fact with a workspaceId is seen by that workspace's bots only;
//   6. else everyone.
// Filters (shared/facts.ts FactFilter), all that are set must hold:
//   repoKey     the fact's repo is this one;
//   labelsAny   the label the fact added (ref.label), else one of its labels;
//   authorTrusted:true  payload.author ∈ trusted authors ∪ owner login — no
//               author, or no trust source, never matches;
//   botIdNot    the fact's ref.botId is not this id ('self' = the bot itself).
//
// The fact log, the wake queue, the bot directory and the trust source are
// ports, resolved when the module starts (setFactoryTriggerPorts); with any of
// the first three missing, start does nothing.

import { setBotRuntimePorts } from './BotRuntime';
import { ACCESS_REQUESTS_FILENAME, AccessRequestStore, getAccessRequestStore, setAccessRequestStore, type AccessCardPort } from './accessRequests';
import { askerGranted, askerIdentity, askersGateEveryAuthor, isDefaultAskers } from '../../shared/botAskers';
import { GOOGLE_RULE_BATCH, heldGoogleRule, isGoogleFactKind } from '../../shared/googleTriggers';
import { MENTION_BATCH, mentionableBot } from '../../shared/githubMention';
import type { MentionWatch } from './githubMentionWatch';
import type { FactAppendResult } from './factLog';
import path from 'node:path';
import { isCoordinatorBot, type BotProfile, type BotTrigger } from '../../shared/bot';
import { factAddressee, type Fact, type FactDraft, type FactFilter, type FactKind } from '../../shared/facts';
import type { WakeItem, WakeReason } from '../../shared/wake';
import { GENERAL_THREAD, dmThreadId, type ThreadId } from '../../shared/room';
import { registerFactoryRpcModule, type FactoryHostDeps } from './factoryHost';
import { REPO_WATCH_FILENAME, RepoWatch, normalizeRepoKey, type WatchGraphql } from './repoWatch';
import { gitlabWatchReader, type GitlabWatchPorts } from './repoWatchGitlab';
import { factThreadId, getRoomWriter } from './roomWriter';
import { factInIsland } from './guestWorkspaces';
import { isGitlabRepoKey, trustedAuthorsOn } from '../github/hostLane';

// ── Ports (shapes of design §14; the real ones are wired by the factory host) ─

export interface FactLogApi {
  /** null = deduplicated or refused */
  append(draft: FactDraft): Fact | null;
  /** The same, saying why nothing was written (factLog.ts). */
  appendResult?(draft: FactDraft): FactAppendResult;
  subscribe(fn: (f: Fact) => void): () => void;
  readSince(cursor: string | null, filter?: FactFilter, limit?: number): { facts: Fact[]; cursor: string | null };
}

export interface WakeSinkApi {
  /** Merges fact wakes per the trigger's batch window; null = dropped. A
   *  keyed wake already queued or run returns that item (wakeQueue.ts). */
  enqueue(input: { botId: string; workspaceId: string; reason: WakeReason; priority: 0 | 1 | 2; threadId?: ThreadId; overCap?: true }): WakeItem | null;
  /** The bot's `guest` wakes waiting to run (wakeQueue.ts GUEST_WAKES_QUEUED_PER_BOT). */
  queuedGuestWakes?(botId: string): number;
  /** Resolves once every change so far is on disk (absent: in memory only). */
  flush?(): Promise<void>;
}

export interface BotDirectoryApi {
  /** Guest workspaces' bots left out (botStore.ts). */
  listEnabled(): BotProfile[];
  listEnabledIncludingGuest?(): BotProfile[];
  get(botId: string): BotProfile | null;
}

/** Who counts as a trusted PR / issue author (factory settings). */
export interface FactoryTrustApi {
  trustedAuthors(): string[];
  /** The signed-in owner's login, or null when unknown. */
  ownerLogin(): string | null;
  /** The owner's login on a GitLab host, or null when unknown (missing: none). */
  ownerLoginOn?(host: string): string | null;
  /** The signed-in owner's login for who-can-ask (botAskers.ts), whatever the
   *  Verifier setting that hides it from the trusted authors; null while it
   *  is not known yet. Missing: ownerLogin. */
  ownLogin?(): string | null;
  /** The same on a GitLab host. Missing: ownerLoginOn. */
  ownLoginOn?(host: string): string | null;
}

export interface FactoryTriggerPorts {
  factLog: FactLogApi;
  wakes: WakeSinkApi;
  bots: BotDirectoryApi;
  /** Missing: authorTrusted never matches. */
  trust?: FactoryTrustApi;
  /** factory settings `enabled`; false pauses the repo watch. Default on. */
  factoryEnabled?: () => boolean;
  /** The gh read of the repo watch; default GhPrReviewService.watchGraphql. */
  graphql?: WatchGraphql;
  /** The glab reads of the repo watch on a GitLab repo; default GlabPrService. */
  gitlab?: GitlabWatchPorts;
}

type PortsResolver = () => Partial<FactoryTriggerPorts> | null;

let resolvePortsImpl: PortsResolver = () => null;

/** Point the module at the real ports (the factory host, at wiring time). */
export function setFactoryTriggerPorts(resolver: PortsResolver): void {
  resolvePortsImpl = resolver;
}

/** The ports when the required ones are all present, else null. */
export function resolvePorts(): FactoryTriggerPorts | null {
  let p: Partial<FactoryTriggerPorts> | null;
  try {
    p = resolvePortsImpl();
  } catch {
    return null;
  }
  if (!p?.factLog || !p.wakes || !p.bots) return null;
  return p as FactoryTriggerPorts;
}

// ── Matching (pure) ────────────────────────────────────────────────────────

const HQ_WIDE_KINDS: ReadonlySet<FactKind> = new Set(['bot.budget_exhausted', 'bot.error', 'bot.refused', 'human.correction']);

/** A routine's `schedule.fired` (routines.ts): its own wake is queued
 *  directly, for its bot only. */
export function isRoutineFact(fact: Fact): boolean {
  return fact.kind === 'schedule.fired' && !!fact.ref?.botId && typeof fact.ref.scheduleId === 'string' && fact.ref.scheduleId.startsWith('routine:');
}

/** Whether a bot can see a fact at all (scope rules 1–6 above). */
export function botSeesFact(bot: Pick<BotProfile, 'id' | 'workspaceId' | 'role' | 'template' | 'repo'>, fact: Fact): boolean {
  if (fact.actor?.kind === 'bot' && fact.actor.id === bot.id) return false;
  // The island first (guestWorkspaces.ts): before the directed and HQ-wide
  // rules, and in place of the fallthrough for a bot in a guest workspace.
  if (!factInIsland(bot.workspaceId, fact)) return false;
  const addressee = factAddressee(fact);
  if (addressee !== null) return addressee === bot.id;
  if (isCoordinatorBot(bot) && HQ_WIDE_KINDS.has(fact.kind)) return true;
  if (fact.repoKey !== undefined) {
    const factRepo = normalizeRepoKey(fact.repoKey);
    return factRepo !== null && factRepo === normalizeRepoKey(bot.repo?.repoKey);
  }
  if (fact.workspaceId !== undefined) return fact.workspaceId === bot.workspaceId;
  return true;
}

function lower(xs: readonly unknown[]): string[] {
  return xs.filter((x): x is string => typeof x === 'string' && x.length > 0).map((x) => x.toLowerCase());
}

/** Whether payload.author is trusted. Unknown author or no trust source → no.
 *  On a GitLab repo the author is a GitLab username: only `host/username`
 *  entries of that host and the owner's login on that host match it. */
export function authorIsTrusted(fact: Fact, trust: FactoryTrustApi | undefined): boolean {
  const author = fact.payload?.author;
  if (!trust || typeof author !== 'string' || !author) return false;
  let trusted: string[];
  try {
    const key = normalizeRepoKey(fact.repoKey);
    if (key && isGitlabRepoKey(key)) {
      const owner = trust.ownerLoginOn?.(key.split('/')[0]) ?? null;
      trusted = [...trustedAuthorsOn(key, trust.trustedAuthors()), ...lower(owner ? [owner] : [])];
    } else {
      const owner = trust.ownerLogin();
      trusted = lower([...trust.trustedAuthors(), ...(owner ? [owner] : [])]);
    }
  } catch {
    return false;
  }
  return trusted.includes(author.toLowerCase());
}

/** The signed-in owner's login on the fact's forge for who-can-ask, or
 *  null while it is not known. */
function ownLoginFor(fact: Fact, trust: FactoryTrustApi | undefined): string | null {
  if (!trust) return null;
  try {
    const key = normalizeRepoKey(fact.repoKey);
    if (key && isGitlabRepoKey(key)) {
      const host = key.split('/')[0];
      return (trust.ownLoginOn ?? trust.ownerLoginOn)?.(host) ?? null;
    }
    return (trust.ownLogin ?? trust.ownerLogin)() ?? null;
  } catch {
    return null;
  }
}

/** Whether the fact's author is the signed-in owner on its forge. */
function authorIsOwner(fact: Fact, trust: FactoryTrustApi | undefined): boolean {
  const author = fact.payload?.author;
  const owner = ownLoginFor(fact, trust);
  return typeof author === 'string' && !!author && !!owner && owner.toLowerCase() === author.toLowerCase();
}

/** A fact a forge author brought in: the repo watch's (actor github), or one
 *  naming an author. */
function authorBearing(fact: Fact): boolean {
  return fact.actor?.kind === 'github' || typeof fact.payload?.author === 'string';
}

/**
 * Whether the fact's author may ask this bot (shared/botAskers.ts): in the
 * default mode the trusted authors, the owner and the bot's extra grants;
 * `only-me` the owner; `these` the owner and the bot's people. A grant
 * matches only for the repository it names. No author: no.
 */
export function askerAllowed(bot: Pick<BotProfile, 'askers'>, fact: Fact, trust: FactoryTrustApi | undefined): boolean {
  const key = normalizeRepoKey(fact.repoKey);
  const identity = key ? askerIdentity(key, fact.payload?.author) : null;
  const granted = identity !== null && key !== null && askerGranted(bot.askers, identity, key);
  switch (bot.askers?.mode ?? 'everyone-trusted') {
    case 'everyone-trusted':
      return authorIsTrusted(fact, trust) || granted;
    case 'only-me':
      return authorIsOwner(fact, trust);
    case 'these':
      return authorIsOwner(fact, trust) || granted;
    default:
      return false;
  }
}

/** A filter's verdict on a fact for this bot: it matches, it fails only
 *  because the author may not ask, or it does not match. */
export type FilterVerdict = 'match' | 'asker' | 'no';

export function filterVerdict(filter: FactFilter | undefined, fact: Fact, bot: Pick<BotProfile, 'id' | 'askers'>, trust: FactoryTrustApi | undefined): FilterVerdict {
  if (filter?.repoKey !== undefined) {
    const want = normalizeRepoKey(filter.repoKey);
    if (want === null || want !== normalizeRepoKey(fact.repoKey)) return 'no';
  }
  if (filter?.labelsAny !== undefined) {
    const want = new Set(lower(filter.labelsAny));
    const have = fact.ref?.label !== undefined
      ? lower([fact.ref.label])
      : lower(Array.isArray(fact.payload?.labels) ? (fact.payload.labels as unknown[]) : []);
    if (!have.some((l) => want.has(l))) return 'no';
  }
  if (filter?.botIdNot !== undefined) {
    const not = filter.botIdNot === 'self' ? bot.id : filter.botIdNot;
    if (fact.ref?.botId === not) return 'no';
  }
  // Out of the default mode the list gates every trigger a forge author
  // brought in, not only those asking for a trusted author.
  const gated = filter?.authorTrusted === true || (askersGateEveryAuthor(bot.askers) && authorBearing(fact));
  if (gated && !askerAllowed(bot, fact, trust)) return 'asker';
  return 'match';
}

/** Whether a fact satisfies a filter for this bot. */
export function filterMatches(filter: FactFilter | undefined, fact: Fact, bot: Pick<BotProfile, 'id' | 'askers'>, trust: FactoryTrustApi | undefined): boolean {
  return filterVerdict(filter, fact, bot, trust) === 'match';
}

/** The fact kinds whose author is the one asking: they opened it. */
const ASK_KINDS: ReadonlySet<Fact['kind']> = new Set<Fact['kind']>(['issue.opened', 'pr.opened']);

/** What a dropped ask is recorded as (accessRequests.ts). */
export interface AskerDrop {
  botId: string;
  workspaceId: string;
  identity: string;
  repoKey: string;
  kind: Fact['kind'];
  ref: { pr?: number; issue?: number; comment?: number };
}

/**
 * The ask a fact makes of a bot that does not take it only because its
 * author may not ask: no trigger matches, and one of the fact's kind fails
 * the asker check alone. Only the repo watch's facts (actor github, its id
 * the author) count, so a fact written by hand never raises one. Pure.
 */
export function askerDrop(bot: BotProfile, fact: Fact, trust: FactoryTrustApi | undefined): AskerDrop | null {
  // Only an ask its author made: a label, CI run or merge is someone else's act.
  if (!ASK_KINDS.has(fact.kind)) return null;
  if (!bot.enabled || isGoogleFactKind(fact.kind) || !botSeesFact(bot, fact)) return null;
  const author = fact.payload?.author;
  if (fact.actor?.kind !== 'github' || typeof author !== 'string' || fact.actor.id !== author) return null;
  const repoKey = normalizeRepoKey(fact.repoKey);
  if (!repoKey || repoKey !== normalizeRepoKey(bot.repo?.repoKey)) return null;
  const identity = askerIdentity(repoKey, author);
  if (!identity) return null;
  // Until the owner's login is known an ask may be their own: none is
  // recorded; and the owner's own ask never is (in the default mode the
  // Verifier setting can leave them out of the trusted authors).
  if (ownLoginFor(fact, trust) === null || authorIsOwner(fact, trust)) return null;
  let asker = false;
  for (const trigger of bot.triggers ?? []) {
    if (trigger.kind !== fact.kind) continue;
    const verdict = filterVerdict(trigger.filter, fact, bot, trust);
    if (verdict === 'match') return null;
    if (verdict === 'asker') asker = true;
  }
  if (!asker) return null;
  const ref: AskerDrop['ref'] = {};
  if (Number.isSafeInteger(fact.ref?.pr)) ref.pr = fact.ref?.pr as number;
  if (Number.isSafeInteger(fact.ref?.issue)) ref.issue = fact.ref?.issue as number;
  return { botId: bot.id, workspaceId: bot.workspaceId, identity, repoKey, kind: fact.kind, ref };
}

/** Whether one fact of a queued facts wake is no longer the bot's to take:
 *  it is of the trigger's kind and now fails the asker check alone (the
 *  owner narrowed who can ask while it waited). Pure. */
export function factAuthorRefused(bot: Pick<BotProfile, 'id' | 'askers'> & Partial<Pick<BotProfile, 'engine' | 'repo'>>, trigger: BotTrigger, fact: Fact, trust: FactoryTrustApi | undefined): boolean {
  // A comment that named the bot is checked again in every mode, the default
  // too; with the owner's login unknown only its asker check can let it run.
  // A bot moved to another repository (or engine) since no longer takes it.
  if (fact.kind === 'mention.received') return trigger.kind === fact.kind && (!mentionTrigger(bot, fact) || !mentionAllowed(bot, fact, trust));
  if (ownLoginFor(fact, trust) === null) return false;
  // A bot on the default list runs what it queued, as it always did; and no
  // fact is refused while the owner's login is not known yet.
  if (isDefaultAskers(bot.askers)) return false;
  return fact.kind === trigger.kind && filterVerdict(trigger.filter, fact, bot, trust) === 'asker';
}

/** Whether a queued facts wake is no longer the bot's to take: every fact of
 *  its trigger's kind is refused (factAuthorRefused). Facts that cannot be
 *  read: not refused. Pure. */
export function wakeAuthorsRefused(bot: Pick<BotProfile, 'id' | 'askers'>, trigger: BotTrigger, facts: readonly Fact[], trust: FactoryTrustApi | undefined): boolean {
  const own = facts.filter((f) => f.kind === trigger.kind);
  return own.length > 0 && own.every((f) => factAuthorRefused(bot, trigger, f, trust));
}

/**
 * A Google fact's trigger: only for the bot it is addressed to, and only
 * while that bot still holds the rule the fact names, on the same account (a
 * rule removed or moved since wakes nothing). Mail is batched, so a burst is
 * one turn; a meeting wakes at once. Pure.
 */
export function googleTrigger(bot: Pick<BotProfile, 'googleRules'>, fact: Fact): BotTrigger | null {
  const rule = heldGoogleRule(bot.googleRules, fact);
  if (!rule) return null;
  return rule.source === 'gmail' ? { kind: fact.kind, batch: { ...GOOGLE_RULE_BATCH } } : { kind: fact.kind };
}

/**
 * Whether a comment's author may have it wake this bot (githubMention.ts):
 * only the repo watch's mention (actor github, its id the author), and an
 * author who may ask the bot in its mode, or the owner, whatever the
 * Verifier setting. Used before the fact is written (repo watch), when it is
 * routed and again before its queued wake runs. Pure.
 */
export function mentionAllowed(bot: Pick<BotProfile, 'askers'>, fact: Fact, trust: FactoryTrustApi | undefined): boolean {
  const author = fact.payload?.author;
  if (fact.kind !== 'mention.received' || fact.actor?.kind !== 'github' || typeof author !== 'string' || fact.actor.id !== author) return false;
  return askerAllowed(bot, fact, trust) || authorIsOwner(fact, trust);
}

/** A mention's trigger: only the bot it names (a directed fact), on an
 *  engine that holds its tools back, batched per thread; never a profile
 *  trigger. Pure. */
export function mentionTrigger(bot: Pick<BotProfile, 'id'> & Partial<Pick<BotProfile, 'engine' | 'repo'>>, fact: Fact): BotTrigger | null {
  if (fact.kind !== 'mention.received' || fact.ref?.botId !== bot.id || !bot.engine || !mentionableBot({ engine: bot.engine, repo: bot.repo })) return null;
  // Only for the repository the bot is on now.
  if (normalizeRepoKey(fact.repoKey) !== normalizeRepoKey(bot.repo?.repoKey)) return null;
  return { kind: fact.kind, filter: { authorTrusted: true }, batch: { ...MENTION_BATCH } };
}

/** What a comment from someone who may not ask the bot is recorded as:
 *  never its text. Null when it is the bot's to take, the owner's, or the
 *  owner's login is not known yet. Pure. */
export function mentionDrop(bot: BotProfile, draft: Fact, trust: FactoryTrustApi | undefined): AskerDrop | null {
  if (!bot.enabled || !mentionTrigger(bot, draft) || mentionAllowed(bot, draft, trust)) return null;
  const author = draft.payload?.author;
  if (draft.actor?.kind !== 'github' || typeof author !== 'string' || draft.actor.id !== author) return null;
  if (ownLoginFor(draft, trust) === null || authorIsOwner(draft, trust)) return null;
  const repoKey = normalizeRepoKey(draft.repoKey);
  if (!repoKey || repoKey !== normalizeRepoKey(bot.repo?.repoKey)) return null;
  const identity = askerIdentity(repoKey, author);
  if (!identity) return null;
  const ref: AskerDrop['ref'] = {};
  if (Number.isSafeInteger(draft.ref?.pr)) ref.pr = draft.ref?.pr as number;
  if (Number.isSafeInteger(draft.ref?.issue)) ref.issue = draft.ref?.issue as number;
  const comment = Number(draft.ref?.messageId);
  if (Number.isSafeInteger(comment) && comment > 0) ref.comment = comment;
  return { botId: bot.id, workspaceId: bot.workspaceId, identity, repoKey, kind: draft.kind, ref };
}

/** The bot's first trigger this fact matches, or null. */
export function matchingTrigger(bot: BotProfile, fact: Fact, trust: FactoryTrustApi | undefined): BotTrigger | null {
  if (!bot.enabled || !botSeesFact(bot, fact)) return null;
  // A Google fact wakes through the bot's rules, never a plain trigger.
  if (isGoogleFactKind(fact.kind)) return googleTrigger(bot, fact);
  // A comment that named the bot wakes it only while its author may ask.
  if (fact.kind === 'mention.received') {
    const trigger = mentionTrigger(bot, fact);
    return trigger && mentionAllowed(bot, fact, trust) ? trigger : null;
  }
  for (const trigger of bot.triggers ?? []) {
    if (trigger.kind === fact.kind && filterMatches(trigger.filter, fact, bot, trust)) return trigger;
  }
  return null;
}

/** 0 human, 1 handoff / verdict / merge, 2 other facts (shared/wake.ts). */
export function wakePriority(kind: FactKind): 0 | 1 | 2 {
  if (kind === 'human.message') return 0;
  if (kind.startsWith('handoff.') || kind === 'verdict.recorded' || kind.startsWith('merge.')) return 1;
  return 2;
}

// ── Engine ─────────────────────────────────────────────────────────────────

export class TriggerEngine {
  private off: (() => void) | null = null;

  constructor(private readonly ports: Pick<FactoryTriggerPorts, 'factLog' | 'wakes' | 'bots' | 'trust'> & { asks?: { note(drop: AskerDrop): unknown } }, private readonly log: (msg: string, err?: unknown) => void = (m, e) => console.warn(`[factory] triggers: ${m}`, e ?? '')) {}

  start(): void {
    if (this.off) return;
    this.off = this.ports.factLog.subscribe((fact) => {
      this.route(fact);
    });
  }

  dispose(): void {
    this.off?.();
    this.off = null;
  }

  /** Enqueue the wakes one fact causes; returns the items the queue kept.
   *  Never throws (the fact log calls this). */
  route(fact: Fact): WakeItem[] {
    // A directed human message already queued its addressee's own wake
    // (humanMessage.ts), so did a delivered handoff (handoffRouter.ts, the
    // wake that carries its run and depth) and a bot's routine firing
    // (routines.ts): one message, hop or firing is one turn, so no trigger
    // adds another.
    if (fact.kind === 'human.message' && fact.ref?.botId) return [];
    if (fact.kind === 'handoff.received' && fact.ref?.botId) return [];
    if (isRoutineFact(fact)) return [];
    let bots: BotProfile[];
    try {
      bots = this.ports.bots.listEnabled();
    } catch (err) {
      this.log('bot directory unreadable; fact not routed', err);
      return [];
    }
    const out: WakeItem[] = [];
    // The wake is pinned to the fact's thread (its PR, issue or task), so the
    // bot's room posts land there and batching stays within one thread.
    let threadId: ThreadId = GENERAL_THREAD;
    try {
      threadId = factThreadId(fact);
    } catch {
      /* general */
    }
    for (const bot of bots) {
      let trigger: BotTrigger | null;
      try {
        trigger = matchingTrigger(bot, fact, this.ports.trust);
      } catch (err) {
        this.log(`trigger match failed for ${bot.id}`, err);
        continue;
      }
      if (!trigger) {
        // A fact the bot takes only but for who may ask it is recorded for
        // the owner (accessRequests.ts).
        if (this.ports.asks) {
          try {
            const drop = askerDrop(bot, fact, this.ports.trust);
            if (drop) this.ports.asks.note(drop);
          } catch (err) {
            this.log(`access request for ${bot.id} not recorded`, err);
          }
        }
        continue;
      }
      try {
        const item = this.ports.wakes.enqueue({
          botId: bot.id,
          workspaceId: bot.workspaceId,
          reason: { kind: 'facts', factIds: [fact.id], trigger },
          priority: wakePriority(fact.kind),
          ...(threadId !== GENERAL_THREAD ? { threadId } : {}),
        });
        if (item) out.push(item);
      } catch (err) {
        this.log(`wake for ${bot.id} not enqueued`, err);
      }
    }
    return out;
  }
}

// ── Module ─────────────────────────────────────────────────────────────────

/** The default gh read: imported lazily so the module costs nothing until it
 *  starts with real ports. */
async function defaultGraphql(): Promise<WatchGraphql> {
  const { ghPrReviewService } = await import('../github/GhPrReviewService');
  return (repoPath, key, query, vars) => ghPrReviewService.watchGraphql(repoPath, key, query, vars);
}

/** The default glab reads, imported lazily as the gh one is. */
async function defaultGitlab(): Promise<GitlabWatchPorts> {
  const { glabPrService } = await import('../github/GlabPrService');
  return {
    graphql: (repoPath, key, query, vars) => glabPrService.watchGraphql(repoPath, key, query, vars),
    commitParents: (repoPath, key, sha) => glabPrService.commitParentsOf(repoPath, key, sha),
  };
}

/** Access requests shown in the room: one `access_request` card per batch,
 *  in the bot's 1:1 with the owner, written by main in wmux's words only
 *  (the bot's name; never the asker's text). Its asks, their count and the
 *  answers come from the store (access.list), not from the card. */
export function accessCardPort(bots: Pick<BotDirectoryApi, 'get'>, rooms: () => ReturnType<typeof getRoomWriter> = getRoomWriter): AccessCardPort {
  return {
    post(req) {
      const writer = rooms();
      const bot = bots.get(req.botId);
      if (!writer || !bot) return null;
      const r = writer.post({
        workspaceId: req.workspaceId,
        threadId: dmThreadId(req.botId),
        kind: 'access_request',
        actor: { kind: 'system' },
        title: `People asked ${bot.name} to work`,
        body: 'Their issues, PRs or comments naming it did not wake it: they are not on its list of who can ask. Answer each on your computer.',
        refs: { accessRequestId: req.id },
        state: 'open',
        clientPostId: `access:${req.id}:${req.lastAt}`,
      });
      return r.ok ? r.card.id : null;
    },
    close(workspaceId, cardId) {
      const writer = rooms();
      if (!writer) return false;
      const card = writer.get(workspaceId, cardId);
      if (!card || card.state !== 'open') return true;
      // A new changedSeq, so a view polling by changes sees it close.
      return writer.touch(workspaceId, cardId, { state: 'resolved' }) !== null;
    },
    refresh(workspaceId, cardId) {
      const writer = rooms();
      if (!writer) return false;
      if (!writer.get(workspaceId, cardId)) return true;
      return writer.touch(workspaceId, cardId, { state: 'open' }) !== null;
    },
  };
}

export function createTriggerModule(deps: Pick<FactoryHostDeps, 'wmuxDir'>, resolve: () => FactoryTriggerPorts | null = resolvePorts) {
  let engine: TriggerEngine | null = null;
  let watch: RepoWatch | null = null;
  let mentions: MentionWatch | null = null;
  let disposed = false;
  // A queued wake whose authors may no longer ask runs no turn. Wired when
  // the module is made, before any module starts, so no wake the runtime
  // takes at launch goes unchecked; the trust is read at each check.
  setBotRuntimePorts({ factAuthorRefused: (profile, trigger, fact) => factAuthorRefused(profile, trigger, fact, resolve()?.trust) });
  return {
    async start(): Promise<void> {
      if (engine || disposed) return;
      const ports = resolve();
      if (!ports) {
        console.info('[factory] triggers: ports not wired; trigger engine and repo watch stay off');
        return;
      }
      const graphql = ports.graphql ?? (await defaultGraphql());
      const gitlab = ports.gitlab ?? (await defaultGitlab());
      if (disposed) return;
      const asks = new AccessRequestStore(path.join(deps.wmuxDir(), 'factory', ACCESS_REQUESTS_FILENAME), { cards: accessCardPort(ports.bots) });
      asks.load();
      setAccessRequestStore(asks);
      // Asks still waiting for a card from before a restart (the room may
      // start after this module: a card that cannot be written yet waits
      // for the store's timer).
      asks.resume();
      engine = new TriggerEngine({ ...ports, asks });
      engine.start();
      watch = new RepoWatch({
        facts: ports.factLog,
        bots: ports.bots,
        graphql,
        gitlab: gitlabWatchReader(gitlab),
        stateFile: path.join(deps.wmuxDir(), 'factory', REPO_WATCH_FILENAME),
        ...(ports.factoryEnabled ? { enabled: ports.factoryEnabled } : {}),
      });
      await watch.start();
      // Comments that name a bot (githubMentionWatch.ts).
      const { ghPrReviewService } = await import('../github/GhPrReviewService');
      const { getBotStore } = await import('./botStore');
      // Imported here: the watch's core imports this module's gate.
      const { MENTION_WATCH_FILENAME, MentionWatch } = await import('./githubMentionWatch');
      if (disposed) return;
      mentions = new MentionWatch({
        facts: ports.factLog,
        allBots: () => getBotStore()?.listOutsideGuest() ?? [],
        trust: ports.trust,
        asks,
        read: (repoPath, key, since, perPage, page) => ghPrReviewService.watchComments(repoPath, key, since, perPage, page),
        stateFile: path.join(deps.wmuxDir(), 'factory', MENTION_WATCH_FILENAME),
        ...(ports.factoryEnabled ? { enabled: ports.factoryEnabled } : {}),
      });
      mentions.start();
    },
    async dispose(): Promise<void> {
      disposed = true;
      mentions?.stop();
      mentions = null;
      const stopping = watch?.dispose();
      engine?.dispose();
      watch = null;
      engine = null;
      const asks = getAccessRequestStore();
      asks?.dispose();
      setAccessRequestStore(null);
      await asks?.flush();
      // The repo watch's last state write lands before quit goes on.
      await stopping;
    },
    /** Tests / diagnostics. */
    get running(): { engine: TriggerEngine | null; watch: RepoWatch | null } {
      return { engine, watch };
    },
  };
}

registerFactoryRpcModule('triggerEngine', (_router, deps) => createTriggerModule(deps));
