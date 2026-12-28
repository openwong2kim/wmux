// ─── Hand grants: which panes the owner handed which bot, until when ──────
//
// Memory only, like leases: an app restart ends every grant. Main is the
// only writer; the owner's window makes, extends and takes back grants
// (BOT_HAND_IPC), and the pieces that see a pane close, an agent change,
// a bot go off or the bots switch go off call the end paths here.
//
// A pane is handed to one bot at a time, so "who drives this pane" has one
// answer. A grant whose last pane ends is gone.
//
// HandReads records, per bot conversation, which panes the bot has read
// (handed or not) and whether anything but its handed reads tainted the
// conversation: a drive send goes only to the one pane the conversation has
// read, so a pane's words cannot be carried to another.
import { BOT_ID_RE } from '../../shared/bot';
import { setHandReadHooks } from './conversationMarks';
import {
  HAND_LEVELS,
  HAND_LIMITS,
  handUntilValid,
  type HandEndReason,
  type HandGrant,
  type HandGrantRequest,
  type HandLevel,
  type HandLogEntry,
  type HandResult,
  type HandedPane,
} from '../../shared/botHand';

/** What changed in a bot's grant: made, moved end time, a send logged, or
 *  panes (all of them when the grant is gone) ended. */
export type HandChange =
  | { kind: 'granted' | 'extended' | 'logged' }
  | { kind: 'ended'; reason: HandEndReason; ptyIds: string[] };

export interface HandGrantsDeps {
  now?: () => number;
  newId?: () => string;
  /** A grant changed or ended (null grant: it is gone). */
  onChange?: (botId: string, grant: HandGrant | null, change: HandChange) => void;
}

const PTY_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

function refuse(code: Extract<HandResult, { ok: false }>['code'], message: string): Extract<HandResult, { ok: false }> {
  return { ok: false, code, message };
}

let counter = 0;

export class HandGrants {
  private readonly grants = new Map<string, HandGrant>();
  /** Counts every bot-wide end (a bot off or stopped, bots off): a grant
   *  asked for before one of them is refused (grant's `epoch`). */
  private revocations = 0;
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly onChange: NonNullable<HandGrantsDeps['onChange']>;

  constructor(deps: HandGrantsDeps = {}) {
    this.now = deps.now ?? Date.now;
    this.newId = deps.newId ?? (() => `hand-${Date.now().toString(36)}-${(counter++).toString(36)}`);
    this.onChange = deps.onChange ?? (() => undefined);
  }

  /** Every live grant (of one bot), oldest first. Expired ones end here. */
  list(botId?: string): HandGrant[] {
    this.sweep();
    return [...this.grants.values()].filter((g) => !botId || g.botId === botId).map(copy);
  }

  /**
   * Make a grant. `agentOf` gives a pane's agent session now (absent: no
   * agent, a shell) and its tag; a pane that is not live is refused.
   */
  grant(
    req: unknown,
    agentOf: (ptyId: string) => { live: boolean; incarnationId?: string; tag?: string },
    opts: { epoch?: number } = {},
  ): HandResult<{ grant: HandGrant }> {
    const r = (req && typeof req === 'object' ? req : {}) as Partial<HandGrantRequest>;
    const now = this.now();
    if (opts.epoch !== undefined && opts.epoch !== this.revocations) {
      return refuse('not_authorized', 'the bot was stopped or turned off while the grant was being made; hand it again');
    }
    if (typeof r.botId !== 'string' || !BOT_ID_RE.test(r.botId)) return refuse('invalid_argument', 'botId must be a bot id');
    if (typeof r.workspaceId !== 'string' || !r.workspaceId) return refuse('invalid_argument', 'workspaceId is required');
    if (!Array.isArray(r.panes) || r.panes.length === 0 || r.panes.length > HAND_LIMITS.PANES_MAX) {
      return refuse('invalid_argument', `hand 1 to ${HAND_LIMITS.PANES_MAX} panes`);
    }
    if (!handUntilValid(r.until, now)) return refuse('invalid_argument', 'the end time must be between a minute and a day from now');
    this.sweep();
    const panes: HandedPane[] = [];
    const seen = new Set<string>();
    for (const p of r.panes) {
      const ptyId = (p as { ptyId?: unknown })?.ptyId;
      const level = (p as { level?: unknown })?.level;
      if (typeof ptyId !== 'string' || !PTY_ID_RE.test(ptyId) || seen.has(ptyId)) return refuse('invalid_argument', 'each pane once, by its id');
      if (!HAND_LEVELS.includes(level as HandLevel)) return refuse('invalid_argument', 'a level is watch or drive');
      seen.add(ptyId);
      const holder = this.holderOf(ptyId);
      if (holder) return refuse('invalid_argument', `a pane is already handed to a bot (${ptyId}); take it back first`);
      const agent = agentOf(ptyId);
      if (!agent.live) return refuse('not_found', `no live pane ${ptyId}`);
      // One bot's tags name one pane each, so a tag never picks between two.
      if (agent.tag && (panes.some((x) => x.tag === agent.tag) || [...this.grants.values()].some((g) => g.botId === r.botId && g.panes.some((x) => x.tag === agent.tag)))) {
        return refuse('invalid_argument', `the bot already has a pane tagged #${agent.tag}`);
      }
      panes.push({
        ptyId,
        level: level as HandLevel,
        ...(agent.tag ? { tag: agent.tag } : {}),
        ...(agent.incarnationId ? { incarnationId: agent.incarnationId } : {}),
      });
    }
    const grant: HandGrant = { grantId: this.newId(), botId: r.botId, workspaceId: r.workspaceId, panes, createdAt: now, until: r.until as number, log: [] };
    this.grants.set(grant.grantId, grant);
    this.onChange(grant.botId, copy(grant), { kind: 'granted' });
    return { ok: true, grant: copy(grant) };
  }

  extend(grantId: unknown, until: unknown): HandResult<{ grant: HandGrant }> {
    this.sweep();
    const g = typeof grantId === 'string' ? this.grants.get(grantId) : undefined;
    if (!g) return refuse('not_found', 'no such grant');
    if (!handUntilValid(until, this.now())) return refuse('invalid_argument', 'the end time must be between a minute and a day from now');
    g.until = until;
    this.onChange(g.botId, copy(g), { kind: 'extended' });
    return { ok: true, grant: copy(g) };
  }

  /** The owner takes back a grant, a bot's grants, or one pane. */
  takeBack(sel: unknown): HandResult<{ ended: number }> {
    const s = (sel && typeof sel === 'object' ? sel : {}) as { grantId?: unknown; botId?: unknown; ptyId?: unknown };
    if (typeof s.grantId === 'string') {
      const g = this.grants.get(s.grantId);
      if (!g) return refuse('not_found', 'no such grant');
      this.end(g, 'taken_back');
      return { ok: true, ended: 1 };
    }
    if (typeof s.botId === 'string') return { ok: true, ended: this.endBot(s.botId, 'taken_back') };
    if (typeof s.ptyId === 'string') return { ok: true, ended: this.endPane(s.ptyId, 'taken_back') };
    return refuse('invalid_argument', 'name a grant, a bot or a pane');
  }

  /** The grant and pane a bot holds on `ptyId`, live now, else null. */
  lookup(botId: string, ptyId: string): { grant: HandGrant; pane: HandedPane } | null {
    this.sweep();
    for (const g of this.grants.values()) {
      if (g.botId !== botId) continue;
      const pane = g.panes.find((p) => p.ptyId === ptyId);
      if (pane) return { grant: copy(g), pane: { ...pane } };
    }
    return null;
  }

  /** A bot's handed pane by `#tag` (or bare tag) or id, within its own grants only. */
  resolve(botId: string, ref: string): { grant: HandGrant; pane: HandedPane } | null {
    const byId = this.lookup(botId, ref);
    if (byId) return byId;
    const want = ref.startsWith('#') ? ref.slice(1) : ref;
    for (const g of this.grants.values()) {
      if (g.botId !== botId) continue;
      const pane = g.panes.find((p) => p.tag !== undefined && p.tag === want);
      if (pane) return { grant: copy(g), pane: { ...pane } };
    }
    return null;
  }

  /** Append to a grant's log (newest LOG_MAX kept). */
  note(grantId: string, entry: HandLogEntry): void {
    const g = this.grants.get(grantId);
    if (!g) return;
    g.log.push({ ...entry, text: entry.text.slice(0, HAND_LIMITS.TEXT_MAX) });
    if (g.log.length > HAND_LIMITS.LOG_MAX) g.log.splice(0, g.log.length - HAND_LIMITS.LOG_MAX);
    this.onChange(g.botId, copy(g), { kind: 'logged' });
  }

  /** A pane closed, its agent changed, or the owner took it back: that
   *  pane leaves its grant. Returns how many grants it was in (0 or 1). */
  endPane(ptyId: string, reason: HandEndReason, grantId?: string): number {
    for (const g of [...this.grants.values()]) {
      // A check made against one grant never ends a later one on the pane.
      if (grantId !== undefined && g.grantId !== grantId) continue;
      const i = g.panes.findIndex((p) => p.ptyId === ptyId);
      if (i < 0) continue;
      g.panes.splice(i, 1);
      if (g.panes.length === 0) {
        this.grants.delete(g.grantId);
        this.onChange(g.botId, null, { kind: 'ended', reason, ptyIds: [ptyId] });
      } else {
        this.onChange(g.botId, copy(g), { kind: 'ended', reason, ptyIds: [ptyId] });
      }
      return 1;
    }
    return 0;
  }

  /** The agent in `ptyId` exited: the pane leaves its grant if it was
   *  handed with an agent (a shell pane, handed with none, stays). */
  endPaneAgent(ptyId: string): number {
    const g = this.holderOf(ptyId);
    return g?.panes.find((p) => p.ptyId === ptyId)?.incarnationId ? this.endPane(ptyId, 'agent_changed') : 0;
  }

  /** The revocation count now: pass it to `grant` from before any await. */
  epoch(): number {
    return this.revocations;
  }

  /** Every grant of a bot ends (off, parked, stopped, deleted, or taken back). */
  endBot(botId: string, reason: HandEndReason): number {
    this.revocations++;
    let n = 0;
    for (const g of [...this.grants.values()]) {
      if (g.botId !== botId) continue;
      this.end(g, reason);
      n++;
    }
    return n;
  }

  /** Every grant ends (the bots switch went off). */
  endAll(reason: HandEndReason): number {
    this.revocations++;
    const all = [...this.grants.values()];
    for (const g of all) this.end(g, reason);
    return all.length;
  }

  /** Grants past their end time end now. */
  sweep(): void {
    const now = this.now();
    for (const g of [...this.grants.values()]) if (g.until <= now) this.end(g, 'expired');
  }

  private holderOf(ptyId: string): HandGrant | null {
    for (const g of this.grants.values()) if (g.panes.some((p) => p.ptyId === ptyId)) return g;
    return null;
  }

  private end(g: HandGrant, reason: HandEndReason): void {
    if (!this.grants.delete(g.grantId)) return;
    this.onChange(g.botId, null, { kind: 'ended', reason, ptyIds: g.panes.map((p) => p.ptyId) });
  }
}

function copy(g: HandGrant): HandGrant {
  return { ...g, panes: g.panes.map((p) => ({ ...p })), log: g.log.map((e) => ({ ...e })) };
}

/** Stands in the read set for reads made before this record existed. */
const UNKNOWN_READS = '(reads before this record)';

/** What one bot conversation has read from panes. */
interface ReadRecord {
  reads: Set<string>;
  /** Something other than its handed reads tainted the conversation:
   *  before its first handed read, or since (noteOtherTaint). */
  otherTaint: boolean;
  /** It has read a handed pane (and so is tainted from then on). */
  handed: boolean;
}

/**
 * Per bot conversation: every pane it read (own-workspace, task and handed
 * panes alike), whether a handed read tainted it, and whether anything else
 * did. It outlives a session that ends and is resumed (the resumed
 * conversation still holds what it read) and is replaced only when a fresh
 * conversation starts; a bot with no record (one not seen starting fresh,
 * as after an app restart) drives nothing. A guest's conversation of its
 * own adds to it.
 */
export class HandReads {
  private readonly byBot = new Map<string, ReadRecord>();
  private readonly kept = new Map<string, ReadRecord | undefined>();

  /** A pane read. `handed`: through a hand grant; `taintedNow`: the
   *  conversation's mark before this read. */
  note(botId: string, ptyId: string, opts: { handed: boolean; taintedNow: boolean }): void {
    let r = this.byBot.get(botId);
    if (!r) {
      // Not seen starting fresh: what it read before is unknown, so it stays
      // unable to drive until a fresh conversation (UNKNOWN_READS).
      r = { reads: new Set([UNKNOWN_READS]), otherTaint: false, handed: false };
      this.byBot.set(botId, r);
    }
    if (opts.handed && !r.handed) {
      r.handed = true;
      if (opts.taintedNow) r.otherTaint = true;
    }
    r.reads.add(ptyId);
  }

  /**
   * Whether a drive send to `ptyId` stays within what this conversation
   * read: nothing read yet, or only that pane; and a conversation tainted
   * before its first handed read sends nothing. `taintedNow` is the
   * conversation's mark now.
   */
  mayDrive(botId: string, ptyId: string, taintedNow: boolean): { ok: true } | { ok: false; code: 'read_other_pane' | 'tainted' } {
    const r = this.byBot.get(botId);
    // No record: this conversation was not seen starting fresh (a resume
    // after an app restart, say), so what it read is unknown.
    if (!r) return { ok: false, code: 'read_other_pane' };
    if ([...r.reads].some((id) => id !== ptyId)) return { ok: false, code: 'read_other_pane' };
    // Tainted only by its own handed reads of this pane: still clean enough to drive it.
    if (taintedNow && (!r.handed || r.otherTaint)) return { ok: false, code: 'tainted' };
    return { ok: true };
  }

  /** Whether every mark the conversation holds came from its handed reads:
   *  it read a handed pane, and nothing else tainted it (noteOtherTaint). */
  onlyHandedMarks(botId: string): boolean {
    const r = this.byBot.get(botId);
    return !!r && r.handed && !r.otherTaint;
  }

  /** The conversation was tainted by something other than a handed read
   *  (a wake with outside text): no drive send from it any more. */
  noteOtherTaint(botId: string): void {
    const r = this.byBot.get(botId);
    if (r) r.otherTaint = true;
  }

  /** The bot started a fresh conversation: an empty record replaces the
   *  old one. Only a conversation seen starting fresh may drive. */
  startFresh(botId: string): void {
    this.byBot.set(botId, { reads: new Set(), otherTaint: false, handed: false });
  }

  /** Whether what the conversation read may keep it from driving some pane. */
  blocked(botId: string): boolean {
    const r = this.byBot.get(botId);
    return !r || r.reads.size > 0;
  }

  /** A routine's own conversation runs: it has a record of its own, and the
   *  bot's conversation gets its own one back after. */
  aside(botId: string): void {
    this.kept.set(botId, this.byBot.get(botId));
    this.startFresh(botId);
  }

  back(botId: string): void {
    const r = this.kept.get(botId);
    this.kept.delete(botId);
    if (r) this.byBot.set(botId, r);
    else this.byBot.delete(botId);
  }

  /** The bot went back to an older conversation: what that one read is not
   *  known any more (as after an app restart). */
  forget(botId: string): void {
    this.byBot.delete(botId);
  }
}

let grantsSingleton: HandGrants | null = null;
let readsSingleton: HandReads | null = null;

/** Main's hand grants (created on first use). */
export function getHandGrants(): HandGrants {
  grantsSingleton ??= new HandGrants({ onChange: (botId, grant, change) => handChangeListener?.(botId, grant, change) });
  return grantsSingleton;
}

/** Main's hand-read record, kept in step with the bots' conversations
 *  (conversationMarks.ts) from its first use. */
export function getHandReads(): HandReads {
  if (!readsSingleton) {
    const reads = new HandReads();
    readsSingleton = reads;
    setHandReadHooks({ otherTaint: (botId) => reads.noteOtherTaint(botId), fresh: (botId) => reads.startFresh(botId), other: (botId) => reads.forget(botId), aside: (botId) => reads.aside(botId), back: (botId) => reads.back(botId), blocked: (botId) => reads.blocked(botId) });
  }
  return readsSingleton;
}

/** A bot parked, disabled or removed: its grants end. */
export function endHandsOnLifecycle(botId: string, event: string): void {
  if (event === 'parked' || event === 'disabled' || event === 'removed') getHandGrants().endBot(botId, 'bot_off');
}

let handChangeListener: HandGrantsDeps['onChange'] | null = null;

/** Told when a grant changes or ends (the window's push, the 1:1 line). */
export function setHandChangeListener(fn: HandGrantsDeps['onChange'] | null): void {
  handChangeListener = fn ?? null;
}

// Installed at load, so every fresh conversation from app start is seen.
getHandReads();

/** Test-only: new grants and a new read record (hooked up again). */
export function __resetHandForTesting(): void {
  grantsSingleton = null;
  readsSingleton = null;
  handChangeListener = null;
  getHandReads();
}
