// Adapted from stablyai/orca@0d01757c8 (src/shared/bots/bot-look-around.ts, src/main/bots/bot-look-around-schedule.ts, src/main/bots/bot-look-around-state.ts), MIT
//
// ─── Look around: settings, schedule and suggestions (main-owned) ──────────
//
// `<wmuxDir>/factory/look-around.json` (shared/botLookAround.ts). Per bot:
// its settings (off by default), the slot it last looked for, its engine
// errors in a row, its last runs, its suggestions, what the owner dismissed
// and started. A look is a `look` wake (shared/wake.ts) the scheduler queues
// at a slot, or the owner's Look now; it is read-only by lookGate
// (wakeTaint.ts). Its look_suggest calls wait here, per look, and are kept
// only when the look ends well; a look that fails, times out or is stopped
// replaces nothing.
//
// Rules:
// - slots are local times between 8:00 and 20:00 (LOOK_SLOTS), each bot
//   offset by 0–10 min of its own, weekdays only unless the owner says
//   otherwise; a slot missed while the app was closed is caught up once,
//   the same day; none from before the look was turned on;
// - only a Claude bot with a repository or a connected folder, in a workspace
//   that is not a guest's, can look; a look queued for one that no longer is never runs
//   (BotRuntime drops it on an engine that does not gate tools);
// - a suggestion's link must be a pull request, issue or CI run of the
//   bot's own repository, written exactly; its text is cleaned of hidden
//   characters and capped; at most LOOK_LIMITS.PER_LOOK per look;
// - LOOK_LIMITS.FAILURES_OFF engine errors in a row turn it off.

import { UNKNOWN_FOLDER, sanitizeConversationFolders } from '../../shared/room';
import { createHash, randomUUID } from 'node:crypto';
import {
  DEFAULT_LOOK_SETTINGS,
  LOOK_EVERY,
  LOOK_LIMITS,
  LOOK_SLOTS,
  type LookRun,
  type LookSettings,
  type LookSuggestion,
  type LookSuggestParams,
} from '../../shared/botLookAround';
import { scanBotText, withoutHiddenText } from '../../shared/botTextScan';
import { isOwnerApprovalText } from '../../shared/botApproval';
import { createFilePersister, readVersionedFile, type FilePersister } from './versionedFile';

export const LOOK_FILE_VERSION = 1;
/** Kept per bot. */
const RUNS_MAX = 20;
const SUGGESTIONS_MAX = 50;
const DISMISSED_MAX = 200;
const STARTED_KEEP_MS = 14 * 24 * 3_600_000;
/** The latest a bot's looks start after the slot. */
const JITTER_MS = 10 * 60_000;

interface BotLook {
  settings: LookSettings;
  /** Turned on at: no slot before it is caught up. */
  since?: number;
  /** The slot it last looked for (scheduled looks only). */
  lastSlot?: number;
  failures: number;
  runs: LookRun[];
  suggestions: LookSuggestion[];
  dismissed: Array<{ key: string; until: number }>;
  started: Array<{ title: string; at: number }>;
}

// ── Pure rules ──────────────────────────────────────────────────────────────

/** A bot's own offset after each slot (0–10 min), so its looks do not all
 *  start at once. Pure. */
export function lookJitter(botId: string): number {
  return createHash('sha256').update(`look\0${botId}`).digest().readUInt32BE(0) % JITTER_MS;
}

/** The slots of the local day `day` falls in, as times (ms). Pure. */
export function slotsOfDay(day: number, every: LookSettings['every']): number[] {
  const d = new Date(day);
  return LOOK_SLOTS[every].map((min) => new Date(d.getFullYear(), d.getMonth(), d.getDate(), Math.floor(min / 60), min % 60, 0, 0).getTime());
}

const weekend = (at: number): boolean => {
  const day = new Date(at).getDay();
  return day === 0 || day === 6;
};

/** The slot a scheduled look is due for at `now`, or null: the latest slot
 *  of today (plus the bot's jitter) at or before now, after the last one it
 *  looked for and not before it was turned on. A missed slot of an earlier
 *  day is never caught up. Pure. */
export function dueSlot(now: number, look: Pick<BotLook, 'settings' | 'since' | 'lastSlot'>, jitter: number): number | null {
  if (!look.settings.on) return null;
  if (look.settings.weekdaysOnly && weekend(now)) return null;
  const due = slotsOfDay(now, look.settings.every).filter((s) => s + jitter <= now).at(-1);
  if (due === undefined) return null;
  if (look.lastSlot !== undefined && due <= look.lastSlot) return null;
  if (look.since !== undefined && due + jitter < look.since) return null;
  return due;
}

/** The next time a scheduled look starts after `now` (for the settings'
 *  "next" line), or null when off. Pure. */
export function nextLookAt(now: number, look: Pick<BotLook, 'settings'>, jitter: number): number | null {
  if (!look.settings.on) return null;
  const today = new Date(now);
  for (let i = 0; i <= 7; i++) {
    // Calendar days, not 24-hour steps (a daylight saving day is 23 or 25 h).
    const day = new Date(today.getFullYear(), today.getMonth(), today.getDate() + i, 12).getTime();
    if (look.settings.weekdaysOnly && weekend(day)) continue;
    const at = slotsOfDay(day, look.settings.every).map((s) => s + jitter).find((s) => s > now);
    if (at !== undefined) return at;
  }
  return null;
}

/** A host and `owner/repo` (or a GitLab `group/…/repo`) from a repoKey
 *  (shared/repoKey.ts), or null. */
function repoParts(repoKey: string | null | undefined): { host: string; path: string } | null {
  const m = typeof repoKey === 'string' ? /^([a-z0-9.-]+)\/((?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+)$/i.exec(repoKey) : null;
  return m ? { host: m[1].toLowerCase(), path: m[2] } : null;
}

/** `link` when it is exactly a pull request, issue or CI run of the bot's
 *  repository, else null: GitHub's /pull, /issues, /actions/runs, or
 *  GitLab's /-/merge_requests, /-/issues, /-/pipelines. Pure. */
export function repoLink(link: unknown, repoKey: string | null | undefined): string | null {
  if (typeof link !== 'string' || link.length > 300) return null;
  const repo = repoParts(repoKey);
  if (!repo) return null;
  const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`^https://${esc(repo.host)}/${esc(repo.path)}/(?:pull|issues|actions/runs|-/merge_requests|-/issues|-/pipelines)/[1-9][0-9]{0,11}$`, 'i');
  return re.test(link) ? link : null;
}

/** One line of a suggestion: hidden characters out, whitespace folded, cut. */
const oneLine = (s: string, max: number): string => withoutHiddenText(s).replace(/\s+/g, ' ').trim().slice(0, max);

/** A suggestion as kept, or why not. Pure. */
export function cleanSuggestion(p: unknown, botId: string, repoKey: string | null | undefined, now: number, id: string = randomUUID()): { ok: true; suggestion: LookSuggestion } | { ok: false; message: string } {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return { ok: false, message: 'a suggestion is an object' };
  const r = p as Partial<Record<keyof LookSuggestParams, unknown>>;
  if (typeof r.title !== 'string' || typeof r.why !== 'string' || typeof r.ask !== 'string') return { ok: false, message: 'a suggestion has a title, why and ask' };
  const title = oneLine(r.title, LOOK_LIMITS.TITLE_MAX);
  const why = oneLine(r.why, LOOK_LIMITS.WHY_MAX);
  const ask = withoutHiddenText(r.ask).trim().slice(0, LOOK_LIMITS.ASK_MAX);
  if (!title || !why || !ask) return { ok: false, message: 'a suggestion has a title, why and ask' };
  // Sent from Start, an ask that reads as the owner's approval would
  // approve the bot's own pending requests above it (approvals.ts).
  if (isOwnerApprovalText(ask)) return { ok: false, message: 'an ask says what to do, in a sentence' };
  // A key in it: refused, never shown.
  if ([title, why, ask].some((t) => scanBotText(t).some((f) => f.kind === 'secret'))) return { ok: false, message: 'a suggestion may not hold a key' };
  const link = r.link === undefined ? null : repoLink(r.link, repoKey);
  const warnings = [...new Set(scanBotText(`${title}\n${why}\n${ask}`).map((f) => f.kind).filter((k): k is NonNullable<LookSuggestion['warnings']>[number] => k !== 'secret'))];
  return {
    ok: true,
    suggestion: { id, botId, title, why, ask, ...(link ? { link } : {}), createdAt: now, ...(warnings.length > 0 ? { warnings } : {}) },
  };
}

/** What a suggestion is matched on: its link, else its title folded. Pure. */
export function suggestionKey(s: Pick<LookSuggestion, 'title' | 'link'>): string {
  if (s.link) return `link:${s.link.toLowerCase()}`;
  const t = s.title.normalize('NFKC').toLowerCase();
  // A title of symbols only keeps its symbols.
  return `title:${t.replace(/[^\p{L}\p{N}]+/gu, ' ').trim() || t.replace(/\s+/g, ' ').trim()}`;
}

function parseSettings(v: unknown): LookSettings {
  const r = v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
  const every = (LOOK_EVERY as readonly unknown[]).includes(r.every) ? (r.every as LookSettings['every']) : DEFAULT_LOOK_SETTINGS.every;
  const focus = typeof r.focus === 'string' ? withoutHiddenText(r.focus).trim().slice(0, LOOK_LIMITS.FOCUS_MAX) : '';
  return { on: r.on === true, every, weekdaysOnly: r.weekdaysOnly !== false, ...(focus ? { focus } : {}) };
}

/** A stored suggestion link: a PR, issue or CI run URL. */
const STORED_LINK = /^https:\/\/[a-z0-9.-]+\/(?:[A-Za-z0-9_.-]+\/)+(?:pull|issues|actions\/runs|-\/merge_requests|-\/issues|-\/pipelines)\/[1-9][0-9]{0,11}$/i;

function isRun(x: unknown): x is LookRun {
  const r = x as Partial<LookRun> | null;
  return !!r && Number.isSafeInteger(r.at) && Number.isSafeInteger(r.ms) && Number.isSafeInteger(r.suggestions)
    && (r.outcome === 'ok' || r.outcome === 'failed' || r.outcome === 'stopped');
}

// ── The store ───────────────────────────────────────────────────────────────

export interface LookAroundDeps {
  file: string;
  now?: () => number;
}

export class LookAroundStore {
  private bots = new Map<string, BotLook>();
  /** The suggestions of each running look, by wake id, kept on `done`. */
  private readonly pending = new Map<string, { botId: string; items: LookSuggestion[] }>();
  private readonly persister: FilePersister;
  private readonly now: () => number;

  constructor(private readonly deps: LookAroundDeps) {
    this.now = deps.now ?? Date.now;
    this.persister = createFilePersister(deps.file, () => ({ version: LOOK_FILE_VERSION, bots: Object.fromEntries(this.bots) }));
  }

  /** Read the file (missing → empty). Throws on another version. */
  load(): void {
    const raw = readVersionedFile(this.deps.file, LOOK_FILE_VERSION);
    const bots = raw && raw.bots && typeof raw.bots === 'object' ? (raw.bots as Record<string, unknown>) : {};
    this.bots = new Map();
    for (const [id, v] of Object.entries(bots)) {
      if (!/^bot-[a-f0-9]{8}$/.test(id) || !v || typeof v !== 'object') continue;
      const r = v as Record<string, unknown>;
      this.bots.set(id, {
        settings: parseSettings(r.settings),
        ...(Number.isSafeInteger(r.since) ? { since: r.since as number } : {}),
        ...(Number.isSafeInteger(r.lastSlot) ? { lastSlot: r.lastSlot as number } : {}),
        failures: Number.isSafeInteger(r.failures) ? Math.max(0, r.failures as number) : 0,
        runs: Array.isArray(r.runs) ? (r.runs as LookRun[]).filter(isRun).slice(-RUNS_MAX) : [],
        suggestions: Array.isArray(r.suggestions) ? (r.suggestions as unknown[]).flatMap((x) => {
          const s = x as Partial<LookSuggestion>;
          if (!s || typeof s.id !== 'string' || !Number.isSafeInteger(s.createdAt)) return [];
          const c = cleanSuggestion(s, id, null, s.createdAt as number, s.id);
          // A stored link was checked against the repository when it was
          // kept; read back, it must still be such a link.
          const link = typeof s.link === 'string' && STORED_LINK.test(s.link) ? s.link : null;
          const folders = Array.isArray(s.folders) ? s.folders.filter((f): f is string => typeof f === 'string') : [];
          return c.ok ? [{ ...c.suggestion, ...(link ? { link } : {}), ...(s.noSearch === true ? { noSearch: true as const } : {}), ...(folders.length > 0 ? { folders } : {}), ...(s.from !== undefined ? { from: sanitizeConversationFolders(s.from) ?? [UNKNOWN_FOLDER] } : {}) }] : [];
        }).slice(-SUGGESTIONS_MAX) : [],
        dismissed: Array.isArray(r.dismissed) ? (r.dismissed as Array<{ key: unknown; until: unknown }>).flatMap((d) => (typeof d?.key === 'string' && Number.isSafeInteger(d.until) ? [{ key: oneLine(d.key, 320), until: d.until as number }] : [])).slice(-DISMISSED_MAX) : [],
        started: Array.isArray(r.started) ? (r.started as Array<{ title: unknown; at: unknown }>).flatMap((d) => (typeof d?.title === 'string' && Number.isSafeInteger(d.at) ? [{ title: oneLine(d.title, LOOK_LIMITS.TITLE_MAX), at: d.at as number }] : [])).slice(-DISMISSED_MAX) : [],
      });
    }
  }

  flush(): Promise<void> {
    return this.persister.settled();
  }

  /** Write the file; a failed write is logged and the change stays in memory. */
  private save(): void {
    this.persister.schedule().catch((err: unknown) => console.warn(`[factory] look around: not saved: ${String(err)}`));
  }

  private of(botId: string): BotLook {
    let b = this.bots.get(botId);
    if (!b) {
      b = { settings: { ...DEFAULT_LOOK_SETTINGS }, failures: 0, runs: [], suggestions: [], dismissed: [], started: [] };
      this.bots.set(botId, b);
    }
    return b;
  }

  settings(botId: string): LookSettings {
    return { ...(this.bots.get(botId)?.settings ?? DEFAULT_LOOK_SETTINGS) };
  }

  /** The owner's settings; turning it on starts counting slots from now. */
  setSettings(botId: string, next: unknown): LookSettings {
    const b = this.of(botId);
    const s = parseSettings(next);
    if (s.on && !b.settings.on) {
      b.since = this.now();
      b.failures = 0;
    }
    b.settings = s;
    this.save();
    return { ...s };
  }

  /** The slot `botId` is due a scheduled look for now, or null. */
  due(botId: string): number | null {
    const b = this.bots.get(botId);
    return b ? dueSlot(this.now(), b, lookJitter(botId)) : null;
  }

  /** A scheduled look was queued for `slot`. */
  markSlot(botId: string, slot: number): void {
    this.of(botId).lastSlot = slot;
    this.save();
  }

  /** Bots with looks on. */
  botsOn(): string[] {
    return [...this.bots].filter(([, b]) => b.settings.on).map(([id]) => id);
  }

  /** Keep a suggestion of the running look `wakeId`, for its end. `from`:
   *  what the look had read in connected folders by then. */
  suggest(botId: string, wakeId: string, p: unknown, repoKey: string | null | undefined, from: Pick<LookSuggestion, 'noSearch' | 'folders' | 'from'> = {}): { ok: true; kept: number } | { ok: false; code: 'too_many' | 'invalid'; message: string } {
    const run = this.pending.get(wakeId) ?? { botId, items: [] };
    if (run.botId !== botId) return { ok: false, code: 'invalid', message: 'not this bot\'s look' };
    if (run.items.length >= LOOK_LIMITS.PER_LOOK) return { ok: false, code: 'too_many', message: `a look suggests at most ${LOOK_LIMITS.PER_LOOK}` };
    const c = cleanSuggestion(p, botId, repoKey, this.now());
    if (!c.ok) return { ok: false, code: 'invalid', message: c.message };
    const key = suggestionKey(c.suggestion);
    if (run.items.some((x) => suggestionKey(x) === key)) return { ok: true, kept: run.items.length };
    run.items.push({ ...c.suggestion, ...(from.noSearch ? { noSearch: true as const } : {}), ...(from.folders?.length ? { folders: from.folders } : {}), ...(from.from ? { from: from.from } : {}) });
    this.pending.set(wakeId, run);
    return { ok: true, kept: run.items.length };
  }

  /** A look ended: on `done` its suggestions join the open ones (the look
   *  was told not to repeat those; dismissed ones stay out), and the run is
   *  recorded; an engine error counts
   *  toward turning it off. Returns true when it was turned off now. */
  ended(botId: string, wakeId: string, outcome: 'done' | 'failed' | 'interrupted' | 'engine', startedAt: number): boolean {
    const run = this.pending.get(wakeId);
    this.pending.delete(wakeId);
    const b = this.of(botId);
    const now = this.now();
    const ok = outcome === 'done';
    const record: LookRun = { at: now, ms: Math.max(0, now - startedAt), suggestions: ok ? run?.items.length ?? 0 : 0, outcome: ok ? 'ok' : outcome === 'interrupted' ? 'stopped' : 'failed' };
    b.runs = [...b.runs, record].slice(-RUNS_MAX);
    let turnedOff = false;
    if (ok) {
      b.failures = 0;
      const hidden = new Set(b.dismissed.filter((d) => d.until > now).map((d) => d.key));
      const open = b.suggestions.filter((s) => now - s.createdAt < LOOK_LIMITS.OPEN_MS);
      const have = new Set(open.map(suggestionKey));
      const added = (run?.items ?? []).filter((s) => !hidden.has(suggestionKey(s)) && !have.has(suggestionKey(s)));
      b.suggestions = [...open, ...added].slice(-SUGGESTIONS_MAX);
    } else if (outcome === 'failed' || outcome === 'engine') {
      b.failures += 1;
      if (b.failures >= LOOK_LIMITS.FAILURES_OFF && b.settings.on) {
        b.settings = { ...b.settings, on: false };
        turnedOff = true;
      }
    }
    this.save();
    return turnedOff;
  }

  /** The open suggestions (expired ones dropped). */
  suggestions(botId: string): LookSuggestion[] {
    const b = this.bots.get(botId);
    if (!b) return [];
    const now = this.now();
    return b.suggestions.filter((s) => now - s.createdAt < LOOK_LIMITS.OPEN_MS);
  }

  lastRun(botId: string): LookRun | undefined {
    return this.bots.get(botId)?.runs.at(-1);
  }

  nextAt(botId: string): number | null {
    const b = this.bots.get(botId);
    return b ? nextLookAt(this.now(), b, lookJitter(botId)) : null;
  }

  /** The owner's Dismiss: gone, and its link or title hidden for a while. */
  dismiss(botId: string, suggestionId: string): boolean {
    const b = this.bots.get(botId);
    const s = b?.suggestions.find((x) => x.id === suggestionId);
    if (!b || !s) return false;
    b.suggestions = b.suggestions.filter((x) => x.id !== suggestionId);
    b.dismissed = [...b.dismissed.filter((d) => d.until > this.now()), { key: suggestionKey(s), until: this.now() + LOOK_LIMITS.DISMISS_MS }].slice(-DISMISSED_MAX);
    this.save();
    return true;
  }

  /** The owner disconnected `folder`: what a look suggested after reading it
   *  goes, that of one still running too. */
  forgetFolder(botId: string, folder: string): void {
    const keep = (s: LookSuggestion): boolean => !s.folders?.includes(folder);
    for (const run of this.pending.values()) if (run.botId === botId) run.items = run.items.filter(keep);
    const b = this.bots.get(botId);
    if (!b || b.suggestions.every(keep)) return;
    b.suggestions = b.suggestions.filter(keep);
    this.save();
  }

  /** An open suggestion, or null. */
  find(botId: string, suggestionId: string): LookSuggestion | null {
    return this.suggestions(botId).find((x) => x.id === suggestionId) ?? null;
  }

  /** The owner sent a started suggestion's words: it leaves the list and is
   *  remembered as started. Returns it, or null. */
  started(botId: string, suggestionId: string): LookSuggestion | null {
    const b = this.bots.get(botId);
    const s = b?.suggestions.find((x) => x.id === suggestionId) ?? null;
    if (!b || !s) return null;
    const now = this.now();
    b.suggestions = b.suggestions.filter((x) => x.id !== suggestionId);
    b.started = [...b.started.filter((x) => now - x.at < STARTED_KEEP_MS), { title: s.title, at: now }];
    this.save();
    return s;
  }

  /** A look's prompt context (wakePrompt.ts WakeLookContext). */
  context(botId: string): { focus?: string; listed: string[]; started: string[]; dismissed: string[] } {
    const b = this.bots.get(botId);
    const now = this.now();
    return {
      ...(b?.settings.focus ? { focus: b.settings.focus } : {}),
      listed: this.suggestions(botId).map((s) => s.title),
      started: (b?.started ?? []).filter((x) => now - x.at < STARTED_KEEP_MS).map((x) => x.title).slice(-20),
      dismissed: (b?.dismissed ?? []).filter((d) => d.until > now).map((d) => d.key.replace(/^(link|title):/, '')).slice(-20),
    };
  }

  /** A removed bot's looks go. */
  forget(botId: string): void {
    if (this.bots.delete(botId)) this.save();
  }
}
