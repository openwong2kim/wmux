// Panes whose last turn ended because their agent's sign-in expired, and the
// one continue message each gets once the account works again. Modelled on
// UsageLimitRegistry; the daemon owns it for the same reasons.
//
// What counts as "the account works" is the hard part. A finished turn of any
// pane on the account does not: a pane that has not failed yet can still hold
// a valid token in memory. Two kinds of evidence are taken:
//   - strong: a pane that itself failed on this account got a prompt from a
//     person after its loss, and the model answered in that turn (a tool hook
//     of the lead, or a confirmed turn end),
//   - weak: the app's [Sign in again] saw the status command say signed in, or
//     an agent started after the losses answered a prompt.
// On weak evidence one pane goes first (the oldest loss that can take the
// message) and the rest wait until the model answers it. A first pane that
// cannot take the message, or whose turn goes nowhere, passes its turn on.
//
// Nothing loops: a pane that fails again after our continue gets no other one
// until a person gives new evidence, and a failure of a turn that started
// after the evidence withdraws it. Memory only: a daemon restart replaces every
// agent process, and session resume owns those panes.

import type { AgentSlug } from '../../shared/agentIdentity';
import type { SessionPromptScheduleResult } from '../../shared/sessionPromptSchedule';

const TICK_MS = 5_000;
/** Between two continues on one account. */
export const AUTH_RESUME_PACE_MS = 10_000;
/** A pane that could not take the message (a draft, a dialog, a hold) is asked again after this. */
export const AUTH_RESUME_RETRY_MS = 30_000;
/** How long the pane that went first may stay silent before the next one is tried. */
export const AUTH_RESUME_PROBE_MS = 5 * 60_000;
/** A sign-in that ran out on a Friday evening is found on Monday. */
export const AUTH_RESUME_FORGET_MS = 72 * 60 * 60_000;

/** The exact agent process a loss was seen on. The session's incarnation alone
 *  survives a relaunch in the same shell, so the pid is part of it. */
export interface AuthResumeIdentity {
  slug: AgentSlug;
  incarnationId: string;
  pid: number;
}

export interface AuthResumeDeps {
  /** The pane's verified agent process, or null: also for a pane whose retry has another owner. */
  identify: (sessionId: string) => AuthResumeIdentity | null;
  /** The guarded continue. `stillWanted` is asked again before the paste and before the Enter. */
  deliverContinue: (sessionId: string, expected: AuthResumeIdentity, stillWanted: () => boolean) => Promise<SessionPromptScheduleResult>;
  now?: () => number;
  log?: (message: string) => void;
}

interface Entry {
  sessionId: string;
  key: string;
  identity: AuthResumeIdentity;
  lostAt: number;
  /** A turn started since the loss: the pane is no longer waiting. */
  promptAt?: number;
  /** That turn is our continue (sent, or being sent). */
  ours: boolean;
  /** The evidence our last continue was spent on, when the pane failed again after it. */
  spentOn?: number;
  retryAt: number;
}

interface Account {
  /** Counts the evidence people gave. */
  evidence: number;
  signal: 'weak' | 'strong' | null;
  since: number;
  /** The pane that went first on weak evidence. */
  probe?: { sessionId: string; at: number };
  nextAt: number;
}

/** Lead hooks that can only follow a model answer. */
const ANSWER_KINDS: ReadonlySet<string> = new Set(['agent.tool_started', 'agent.activity', 'agent.awaiting_permission']);

export class AuthResumeRegistry {
  private readonly entries = new Map<string, Entry>();
  private readonly accounts = new Map<string, Account>();
  /** Pane → continue it automatically (the app's setting); kept while the pane lives. */
  private readonly armed = new Map<string, boolean>();
  private readonly lastPromptAt = new Map<string, number>();
  /** Pane → its agent process and when that was first seen. */
  private readonly agents = new Map<string, { pid: number; startedAt: number; answered: boolean }>();
  private ticking = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly now: () => number;

  constructor(private readonly deps: AuthResumeDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** The app's per-pane switch. False for a pane with nothing to continue. */
  setArmed(sessionId: string, on: boolean): boolean {
    if (!this.entries.has(sessionId)) return false;
    this.armed.set(sessionId, on);
    this.ensureTimer();
    return true;
  }

  /** A turn of this pane ended on its sign-in. */
  noteLost(sessionId: string, key: string): void {
    const now = this.now();
    const prev = this.entries.get(sessionId);
    const account = this.account(key);
    const promptAt = this.lastPromptAt.get(sessionId);
    // A turn that started after the evidence and still failed: the account
    // does not work after all. One that started before it proves nothing.
    if (account.signal && (prev?.ours === true || promptAt === undefined || promptAt >= account.since)) {
      this.deps.log?.(`[auth] ${sessionId} failed on its sign-in again; no pane of that account is continued`);
      account.signal = null;
      account.probe = undefined;
    }
    const identity = this.deps.identify(sessionId);
    if (!identity) {
      this.entries.delete(sessionId);
      return;
    }
    this.entries.set(sessionId, {
      sessionId, key, identity, lostAt: now, ours: false, retryAt: 0,
      ...(prev?.ours ? { spentOn: account.evidence } : {}),
    });
    this.ensureTimer();
  }

  /** A hook of exactly this pane. `subagent`: it is not the lead's own. */
  noteHook(sessionId: string, key: string, kind: string, at: number, subagent: boolean): void {
    if (kind === 'agent.user_prompt_submit') {
      this.lastPromptAt.set(sessionId, at);
      const entry = this.entries.get(sessionId);
      if (entry && at >= entry.lostAt) entry.promptAt = at;
      return;
    }
    if (!subagent && ANSWER_KINDS.has(kind)) this.noteAnswer(sessionId, key, at);
  }

  /** The model answered in this pane: a lead tool hook, or a confirmed normal turn end. */
  noteAnswer(sessionId: string, key: string, at: number): void {
    const entry = this.entries.get(sessionId);
    if (entry) {
      if (entry.promptAt === undefined || at < entry.promptAt) return;
      this.entries.delete(sessionId);
      const account = this.account(entry.key);
      if (!entry.ours) this.evidence(entry.key, 'strong', sessionId);
      else if (account.probe?.sessionId === sessionId) {
        account.probe = undefined;
        account.signal = 'strong';
        this.deps.log?.(`[auth] ${sessionId} works again; its account's other panes follow`);
        this.ensureTimer();
      }
      return;
    }
    const agent = this.agents.get(sessionId);
    const promptAt = this.lastPromptAt.get(sessionId);
    if (!agent || agent.answered || promptAt === undefined || promptAt < agent.startedAt || at < promptAt) return;
    agent.answered = true;
    const losses = [...this.entries.values()].filter((e) => e.key === key);
    if (losses.length > 0 && losses.every((e) => e.lostAt < agent.startedAt)) this.evidence(key, 'weak', sessionId);
  }

  /** The app's status check said this account is signed in. */
  noteSignedIn(key: string): void {
    this.evidence(key, 'weak', 'sign in again');
  }

  /** A turn of this pane ended on something other than its sign-in. */
  noteOtherFailure(sessionId: string, at: number): void {
    const entry = this.entries.get(sessionId);
    if (entry?.promptAt !== undefined && at >= entry.promptAt) this.forget(sessionId);
  }

  /** An agent process runs in the pane. A new one is a new conversation. */
  noteAgent(sessionId: string, pid: number): void {
    if (this.agents.get(sessionId)?.pid === pid) return;
    if (this.entries.get(sessionId)?.identity.pid !== pid) this.forget(sessionId);
    this.agents.set(sessionId, { pid, startedAt: this.now(), answered: false });
  }

  /** This loss is nobody's to continue any more. */
  forget(sessionId: string): void {
    const entry = this.entries.get(sessionId);
    this.entries.delete(sessionId);
    if (!entry) return;
    const account = this.accounts.get(entry.key);
    if (account?.probe?.sessionId === sessionId) account.probe = undefined;
  }

  /** The pane's agent ended or was replaced: what it was told is gone with it. */
  agentGone(sessionId: string): void {
    this.forget(sessionId);
    this.lastPromptAt.delete(sessionId);
    this.agents.delete(sessionId);
  }

  /** The pane closed. */
  drop(sessionId: string): void {
    this.agentGone(sessionId);
    this.armed.delete(sessionId);
  }

  /** One pass over the accounts with evidence. Never overlaps itself. Public for tests. */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const now = this.now();
      for (const e of [...this.entries.values()]) if (now - e.lostAt >= AUTH_RESUME_FORGET_MS) this.forget(e.sessionId);
      for (const [key, account] of this.accounts) {
        if (!account.signal || now < account.nextAt) continue;
        if (account.probe && now - account.probe.at < AUTH_RESUME_PROBE_MS) continue;
        account.probe = undefined;
        await this.sendNext(key, account);
      }
      if (this.timer && ![...this.entries.values()].some((e) => this.accounts.get(e.key)?.signal)) this.stopTimer();
    } finally {
      this.ticking = false;
    }
  }

  dispose(): void {
    this.stopTimer();
    for (const m of [this.entries, this.accounts, this.armed, this.lastPromptAt, this.agents]) m.clear();
  }

  /** Continue the oldest waiting pane that can take the message. */
  private async sendNext(key: string, account: Account): Promise<void> {
    const { evidence } = account;
    const waiting = [...this.entries.values()]
      .filter((e) => e.key === key && this.waits(e) && e.spentOn !== evidence && this.now() >= e.retryAt)
      .sort((a, b) => a.lostAt - b.lostAt);
    for (const entry of waiting) {
      const stillWanted = (): boolean => this.entries.get(entry.sessionId) === entry && entry.promptAt === undefined
        && this.armed.get(entry.sessionId) === true && account.signal !== null;
      if (!stillWanted()) continue;
      // Claimed before the send: its hooks can arrive before the send returns.
      entry.ours = true;
      if (account.signal === 'weak') account.probe = { sessionId: entry.sessionId, at: this.now() };
      const result = await this.deps.deliverContinue(entry.sessionId, entry.identity, stillWanted).catch(() => 'error' as const);
      this.deps.log?.(`[auth] ${entry.sessionId} continue after sign-in: ${result}`);
      if (result === 'sent') {
        account.nextAt = this.now() + AUTH_RESUME_PACE_MS;
        return;
      }
      if (account.probe?.sessionId === entry.sessionId) account.probe = undefined;
      entry.ours = false;
      if (result === 'unavailable' || result === 'session_changed') {
        if (this.entries.get(entry.sessionId) === entry) this.entries.delete(entry.sessionId);
      } else if (result === 'error') {
        entry.spentOn = evidence; // the text may be in the composer: never typed twice
      } else {
        entry.retryAt = this.now() + AUTH_RESUME_RETRY_MS;
      }
      if (!account.signal) return;
    }
  }

  private waits(e: Entry): boolean {
    return !e.ours && e.promptAt === undefined && this.armed.get(e.sessionId) === true;
  }

  private evidence(key: string, signal: 'weak' | 'strong', from: string): void {
    // Strong evidence stands for a turn still running from before it, too.
    if (signal === 'weak' && ![...this.entries.values()].some((e) => e.key === key)) return;
    const account = this.account(key);
    account.evidence += 1;
    if (signal === 'strong' || account.signal === null) {
      account.signal = signal;
      account.since = this.now();
      if (signal === 'strong') account.probe = undefined;
    }
    this.deps.log?.(`[auth] an account works again (${signal}, ${from})`);
    this.ensureTimer();
  }

  private account(key: string): Account {
    let account = this.accounts.get(key);
    if (!account) this.accounts.set(key, account = { evidence: 0, signal: null, since: 0, nextAt: 0 });
    return account;
  }

  private ensureTimer(): void {
    if (this.timer || ![...this.entries.values()].some((e) => this.accounts.get(e.key)?.signal)) return;
    this.timer = setInterval(() => { void this.tick(); }, TICK_MS);
    this.timer.unref?.();
  }

  private stopTimer(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
