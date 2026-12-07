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
// A repository without a cursor (a new watch, or the first run of this
// version) takes a baseline: the cursor is set to now and nothing is emitted.
// While the owner's own login is not known yet nothing is read, so an ask of
// the owner's is never refused for want of it. GitLab repositories are not
// read (a GitLab bot has no handle).

import fs from 'node:fs';
import type { BotProfile } from '../../shared/bot';
import { MENTION_LIMITS, botHandles } from '../../shared/githubMention';
import { atomicReadJSONSync, atomicWriteJSONSync } from '../../daemon/util/atomicWrite';
import { isGitlabRepoKey } from '../github/hostLane';
import { mentionPoll, mentionSince, parseComment, type MentionCursor } from './githubMentionCore';
import { watchedRepos } from './repoWatch';
import type { AskerDrop, FactLogApi, FactoryTrustApi } from './triggerEngine';

export const MENTION_WATCH_FILENAME = 'mention-watch.json';
const POLL_MS = 60_000;

export interface MentionWatchPorts {
  facts: Pick<FactLogApi, 'append'>;
  /** Every bot (enabled or not): handles resolve over all of them. */
  allBots: () => BotProfile[];
  trust: FactoryTrustApi | undefined;
  asks: { note(drop: AskerDrop): unknown } | null;
  read: (repoPath: string, repoKey: string, sinceIso: string, perPage: number) => Promise<{ ok: true; value: unknown } | { ok: false }>;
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
  return { at: o.at, id: o.id as number, seen };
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
      const raw = fs.existsSync(ports.stateFile) ? atomicReadJSONSync(ports.stateFile) as Record<string, unknown> | null : null;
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
    if (this.ports.enabled && !this.ports.enabled()) return;
    // The owner's own login decides whether an ask is theirs: wait for it.
    if (!this.ports.trust?.ownLogin?.()) return;
    const all = this.ports.allBots();
    const { watched } = watchedRepos(all);
    const handles = botHandles(all);
    let changed = false;
    const live = new Set<string>();
    for (const repo of watched) {
      if (isGitlabRepoKey(repo.repoKey)) continue;
      const bots = all.filter((b) => b.repo && b.repo.repoKey && repo.repoKey === b.repo.repoKey.toLowerCase().replace(/\.git$/, ''));
      if (!bots.some((b) => b.enabled && handles.get(b.id)?.kind === 'handle')) continue;
      live.add(repo.repoKey);
      const cursor = this.cursors.get(repo.repoKey);
      if (!cursor) {
        // A baseline: nothing that came before is announced.
        this.cursors.set(repo.repoKey, { at: new Date(this.now()).toISOString(), id: 0, seen: [] });
        changed = true;
        continue;
      }
      const r = await this.ports.read(repo.repoPath, repo.repoKey, mentionSince(cursor), MENTION_LIMITS.PAGE);
      if (!r.ok || !Array.isArray(r.value)) continue;
      const comments = r.value.map(parseComment).filter((c): c is NonNullable<typeof c> => c !== null);
      const res = mentionPoll({ repoKey: repo.repoKey, bots, comments, cursor, full: r.value.length >= MENTION_LIMITS.PAGE, trust: this.ports.trust, now: this.now() });
      // Refused ids are in the cursor's seen set before any note: a replay never bumps a request twice.
      this.cursors.set(repo.repoKey, res.cursor);
      this.save();
      for (const d of res.drops) {
        try { this.ports.asks?.note(d); } catch (err) { this.log('access request not noted', err); }
      }
      for (const f of res.facts) {
        const out = this.ports.facts.append(f);
        if (!out) this.log(`mention on ${repo.repoKey} not written (refused by the fact log)`);
      }
      changed = false;
    }
    // A repository no bot can be mentioned on any more starts from a new baseline later.
    for (const k of [...this.cursors.keys()]) if (!live.has(k)) { this.cursors.delete(k); changed = true; }
    if (changed) this.save();
  }

  private save(): void {
    try {
      atomicWriteJSONSync(this.ports.stateFile, { version: 1, repos: Object.fromEntries(this.cursors) });
    } catch (err) {
      this.log('state not saved', err);
    }
  }
}
