// ─── The mention watch: comments that name a bot, every 60 s ───────────────
//
// For each repository an enabled bot acts on (repoWatch.ts watchedRepos) and
// that has at least one bot with a handle (shared/githubMention.ts), one REST
// read of the comments updated since its cursor (GhPrReviewService
// watchComments, behind the shared rate-limit breaker), handed to the pure
// poll (githubMentionCore.ts): facts are appended for authors who may ask,
// access requests noted for the rest (no text), and the cursor saved in
// `<wmuxDir>/factory/mention-watch.json`.
//
// A repository without a cursor (a new watch, the first run of this version,
// or bots turned on again) takes a baseline: nothing created before it counts.
// Facts are written before the cursor moves; a failed write reads the page again.
// While the owner's own login is not known yet nothing is read, so an ask of
// the owner's is never refused for want of it. GitLab repositories are not
// read (a GitLab bot has no handle).

import type { BotProfile } from '../../shared/bot';
import { MENTION_LIMITS, botHandles } from '../../shared/githubMention';
import type { FactDraft } from '../../shared/facts';
import { normalizeRepoKey } from '../../shared/repoKey';
import { atomicReadJSONSync, atomicWriteJSONSync } from '../../daemon/util/atomicWrite';
import { isGitlabRepoKey } from '../github/hostLane';

const github = (repoKey: string): boolean => !isGitlabRepoKey(repoKey);
import { mentionPoll, mentionSince, parseComment, type MentionCursor } from './githubMentionCore';
import { watchedRepos } from './repoWatch';
import type { AskerDrop, FactLogApi, FactoryTrustApi } from './triggerEngine';

export const MENTION_WATCH_FILENAME = 'mention-watch.json';
const POLL_MS = 60_000;

export interface MentionWatchPorts {
  facts: Pick<FactLogApi, 'append' | 'appendResult'>;
  /** Every bot (enabled or not): handles resolve over all of them. */
  allBots: () => BotProfile[];
  trust: FactoryTrustApi | undefined;
  asks: { note(drop: AskerDrop): unknown } | null;
  read: (repoPath: string, repoKey: string, sinceIso: string, perPage: number, page: number) => Promise<{ ok: true; value: unknown } | { ok: false }>;
  stateFile: string;
  enabled?: () => boolean;
  now?: () => number;
  log?: (msg: string, err?: unknown) => void;
}

function okCursor(raw: unknown): MentionCursor | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.at !== 'string' || !Number.isFinite(Date.parse(o.at)) || !Number.isSafeInteger(o.id)) return null;
  const seen = Array.isArray(o.seen) ? o.seen.filter((n): n is number => Number.isSafeInteger(n) && (n as number) > 0).slice(-MENTION_LIMITS.SEEN) : [];
  const noOverlap = o.noOverlap === true ? { noOverlap: true } : {};
  const floor = typeof o.floor === 'string' && Number.isFinite(Date.parse(o.floor)) ? { floor: o.floor } : {};
  return { at: o.at, id: o.id as number, seen, ...floor, ...noOverlap };
}

export class MentionWatch {
  private cursors = new Map<string, MentionCursor>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private stopped = false;
  private readonly now: () => number;
  private readonly log: (msg: string, err?: unknown) => void;

  constructor(private readonly ports: MentionWatchPorts) {
    this.now = ports.now ?? Date.now;
    this.log = ports.log ?? ((m, e) => console.warn(`[factory] mention watch: ${m}`, e ?? ''));
    try {
      // The atomic read also recovers the backup a stopped write left.
      const raw = atomicReadJSONSync(ports.stateFile) as Record<string, unknown> | null;
      const repos = raw && raw.version === 1 && raw.repos && typeof raw.repos === 'object' ? raw.repos as Record<string, unknown> : {};
      for (const [k, v] of Object.entries(repos)) {
        const c = okCursor(v);
        if (c) this.cursors.set(k, c);
      }
    } catch (err) {
      this.log('state unreadable; repositories take a new baseline', err);
    }
  }

  start(): void {
    this.schedule(5_000);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private schedule(ms: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => { void this.tick(); }, ms);
    (this.timer as { unref?: () => void }).unref?.();
  }

  /** One pass over the watched repositories (tests call it directly). */
  async tick(): Promise<void> {
    if (this.running || this.stopped) return;
    this.running = true;
    try {
      await this.pass();
    } catch (err) {
      this.log('pass failed', err);
    } finally {
      this.running = false;
      this.schedule(POLL_MS);
    }
  }

  private async pass(): Promise<void> {
    if (this.ports.enabled && !this.ports.enabled()) {
      // Bots off: every repository starts from a new baseline when they come back.
      if (this.cursors.size > 0) { this.cursors.clear(); this.save(); }
      return;
    }
    // The owner's own login decides whether an ask is theirs: wait for it.
    const trust = this.ports.trust;
    if (!(trust?.ownLogin ? trust.ownLogin() : trust?.ownerLogin())) return;
    const all = this.ports.allBots();
    const handles = botHandles(all, github);
    // The repository cap counts only repositories a bot can be named on.
    const { watched } = watchedRepos(all.filter((b) => b.enabled && handles.get(b.id)?.kind === 'handle'));
    let changed = false;
    const live = new Set<string>();
    for (const repo of watched) {
      if (this.stopped) return;
      live.add(repo.repoKey);
      const cursor = this.cursors.get(repo.repoKey);
      if (!cursor) {
        // A baseline: nothing created before it is ever announced.
        const at = new Date(this.now()).toISOString();
        this.cursors.set(repo.repoKey, { at, id: 0, seen: [], floor: at });
        changed = true;
        continue;
      }
      const read = await this.readAll(repo.repoPath, repo.repoKey, mentionSince(cursor));
      if (this.stopped) return;
      if (!read) continue;
      const comments = read.items.map(parseComment).filter((c): c is NonNullable<typeof c> => c !== null);
      // The bots as they are now: who can ask may have changed during the read.
      const bots = this.ports.allBots().filter((b) => normalizeRepoKey(b.repo?.repoKey) === repo.repoKey);
      const polled = mentionPoll({ repoKey: repo.repoKey, bots, comments, cursor, trust: this.ports.trust, now: this.now(), github });
      // A read cut at the page cap goes on from its last comment, without the overlap.
      const res = read.capped ? { ...polled, cursor: { ...polled.cursor, noOverlap: true } } : polled;
      // Facts first: a replay is dropped by their dedupe key, so the cursor
      // moves only once each is written (or was already).
      if (!res.facts.every((f) => this.write(repo.repoKey, f))) continue;
      // Refused ids are in the saved cursor before any note: a replay never bumps a request twice.
      this.cursors.set(repo.repoKey, res.cursor);
      this.save();
      changed = false;
      for (const d of res.drops) {
        try { this.ports.asks?.note(d); } catch (err) { this.log('access request not noted', err); }
      }
    }
    // A repository no bot can be mentioned on any more starts from a new baseline later.
    for (const k of [...this.cursors.keys()]) if (!live.has(k)) { this.cursors.delete(k); changed = true; }
    if (changed) this.save();
  }

  /** Every page of one read while each comes back full (at most PAGES); null when a page fails. */
  private async readAll(repoPath: string, repoKey: string, since: string): Promise<{ items: unknown[]; capped: boolean } | null> {
    const items: unknown[] = [];
    for (let page = 1; page <= MENTION_LIMITS.PAGES; page += 1) {
      const r = await this.ports.read(repoPath, repoKey, since, MENTION_LIMITS.PAGE, page);
      if (!r.ok || !Array.isArray(r.value)) return null;
      items.push(...r.value);
      if (r.value.length < MENTION_LIMITS.PAGE || this.stopped) return { items, capped: false };
    }
    return { items, capped: true };
  }

  /** Whether a fact is in the log (written now or before). */
  private write(repoKey: string, f: FactDraft): boolean {
    const facts = this.ports.facts;
    if (typeof facts.appendResult === 'function') {
      const r = facts.appendResult(f);
      if (r.ok || r.code === 'duplicate') return true;
      this.log(`mention on ${repoKey} not written (${r.code})`);
      // A refusal of the fact itself will not pass on a retry either.
      return r.code === 'invalid' || r.code === 'too_large';
    }
    // No reason given: a refusal cannot be told from a duplicate.
    facts.append(f);
    return true;
  }

  private save(): void {
    try {
      atomicWriteJSONSync(this.ports.stateFile, { version: 1, repos: Object.fromEntries(this.cursors) });
    } catch (err) {
      this.log('state not saved', err);
    }
  }
}
