// ─── Skills the owner decides in a window of their own ─────────────────────
//
// An approval card shows a skill whole, up to SKILL_LIMITS.DIFF_MAX. A longer
// one waits here, and a plain notice in the bot's chat leads to a window that
// shows each file. The same window gives a skill a bot already has to other
// bots, and takes a bot one version back.
//
// Main is the only writer, and the approval is bound to what was shown: opening
// the window holds the exact files, their hash and what each bot has of that
// name now, under a token for that window and one decision (SkillWindowTokens).
// The press names the token, the hash and the bots; each bot's store checks the
// text again and that its version is still the one shown (BotSkillStore
// approveText). Nothing here is a pipe method: no bot, phone or rule decides.
//
// On disk, apart from approvals.json and bot-skills.json (an app without this
// window would show Approve on a request whose text it cannot show):
//   <wmuxDir>/factory/skill-reviews/<id>.json   one record; its files while it waits
//   <wmuxDir>/factory/skill-earlier/<botId>.json   per skill, the version before

import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { BOT_ID_RE } from '../../shared/bot';
import { SKILL_NAME_RE, SKILL_WINDOW_LIMITS, type SkillReviewView, type SkillWindowResult, type SkillWindowView } from '../../shared/botSkill';
import type { ThreadId } from '../../shared/room';
import { atomicWriteJSONSync } from '../../daemon/util/atomicWrite';
import { redactStoredSecrets } from './secretRedaction';
import { readVersionedFile } from './versionedFile';
import { skillHash, storedKeyIn, type SkillFiles, type SkillTextFrom } from './botSkills';

const FILE_VERSION = 1;
const REVIEW_ID_RE = /^skr-[A-Za-z0-9_-]{12}$/;

export interface SkillReview {
  id: string;
  /** proposal: a bot's own, too long for a card. give: one a bot has, for
   *  others. back: a bot's version before. */
  kind: 'proposal' | 'give' | 'back';
  /** The bot that proposed it, or has it. */
  botId: string;
  workspaceId: string;
  threadId: ThreadId;
  /** The bot's turn that proposed it (earlierRuns.ts). */
  wakeId?: string;
  /** The line in the chat that leads to it: closed when it ends. */
  cardId?: string;
  /** Where the text came from, when not from the bot itself. */
  origin?: SkillWindowView['origin'];
  /** Asked for in a conversation that may hold something from a signed-in app. */
  maybeSignedIn?: true;
  /** Asked for in a conversation that saves nothing by itself: the owner's
   *  message (one proposal per message) and its start, as the window quotes it. */
  ownerCardId?: string;
  asked?: string;
  /** Pages it had read only the start of (webAddresses.ts cutPages). */
  partly?: string[];
  name: string;
  hash: string;
  version: string;
  description: string;
  reason: string;
  state: 'waiting' | 'decided' | 'denied' | 'expired' | 'replaced';
  /** One per bot the owner ticked. */
  results: SkillWindowResult[];
  createdAt: number;
  updatedAt: number;
}

interface Stored extends SkillReview {
  files?: SkillFiles;
}

function isFiles(v: unknown): v is SkillFiles {
  const f = v as SkillFiles | null;
  return !!f && typeof f === 'object' && typeof f.content === 'string' && Array.isArray(f.references)
    && f.references.every((r) => !!r && typeof r.name === 'string' && typeof r.content === 'string');
}

function removeQuietly(file: string): boolean {
  let gone = true;
  for (const f of [file, `${file}.bak`]) {
    try {
      fs.rmSync(f, { force: true });
    } catch {
      gone = false;
    }
  }
  return gone;
}

export class SkillReviewStore {
  private readonly dir: string;
  private readonly all = new Map<string, Stored>();

  constructor(private readonly opts: { wmuxDir: string; now?: () => number; ended?: (r: SkillReview) => void }) {
    this.dir = path.join(opts.wmuxDir, 'factory', 'skill-reviews');
    let names: string[] = [];
    try {
      names = fs.readdirSync(this.dir);
    } catch {
      return;
    }
    // A write cut short leaves the backup alone, which the reader takes.
    for (const n of new Set(names.map((x) => x.replace(/\.bak$/, '')))) {
      const id = n.endsWith('.json') ? n.slice(0, -5) : '';
      if (!REVIEW_ID_RE.test(id)) continue;
      try {
        const r = readVersionedFile(path.join(this.dir, n), FILE_VERSION)?.review as Stored | undefined;
        this.dropOld(n);
        if (!r || r.id !== id || !BOT_ID_RE.test(r.botId) || !SKILL_NAME_RE.test(r.name) || typeof r.hash !== 'string' || !Number.isSafeInteger(r.createdAt) || !Array.isArray(r.results)) continue;
        // A waiting one is worth nothing without the text it was written with.
        if (r.state === 'waiting' && (!isFiles(r.files) || skillHash(r.files) !== r.hash)) continue;
        this.all.set(id, r);
      } catch {
        // One unreadable record loses that one only.
        this.dropOld(n);
      }
    }
    this.sweep();
  }

  /** A file that is not taken goes once it is past the time a record is
   *  kept; one a newer wmux wrote stays. */
  private dropOld(name: string): void {
    const file = path.join(this.dir, name);
    try {
      if (this.now() - fs.statSync(file).mtimeMs < SKILL_WINDOW_LIMITS.RETAIN_MS) return;
      let version: unknown;
      try { version = (JSON.parse(fs.readFileSync(file, 'utf8')) as { version?: unknown } | null)?.version; } catch { version = undefined; }
      if (typeof version === 'number' && version > FILE_VERSION) return;
      removeQuietly(file);
    } catch {
      /* looked at again at the next start */
    }
  }

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  private write(r: Stored): boolean {
    try {
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      atomicWriteJSONSync(path.join(this.dir, `${r.id}.json`), { version: FILE_VERSION, review: r });
      this.all.set(r.id, r);
      return true;
    } catch (err) {
      console.warn(`[factory] skill review ${r.id} not written: ${String(err)}`);
      return false;
    }
  }

  /** A bot's long proposal waits for the owner. One waits per bot and skill:
   *  once the owner is told of this one, `replaced` ends the one before. */
  add(r: Omit<SkillReview, 'id' | 'kind' | 'state' | 'results' | 'createdAt' | 'updatedAt'> & { files: SkillFiles }): { ok: true; review: SkillReview; duplicate?: true } | { ok: false; code: 'too_many' | 'write_failed'; message: string } {
    this.sweep();
    const waiting = this.waiting(r.botId);
    const same = waiting.find((w) => w.name === r.name && w.hash === r.hash);
    if (same) return { ok: true, review: same, duplicate: true };
    if (!waiting.some((w) => w.name === r.name) && waiting.length >= SKILL_WINDOW_LIMITS.WAITING_PER_BOT) return { ok: false, code: 'too_many', message: `${waiting.length} long skills already wait for the owner to read` };
    const at = this.now();
    const next: Stored = { ...r, description: redactStoredSecrets(r.description), reason: redactStoredSecrets(r.reason), ...(r.asked !== undefined ? { asked: redactStoredSecrets(r.asked) } : {}), ...(r.partly ? { partly: r.partly.map(redactStoredSecrets) } : {}), id: `skr-${randomBytes(9).toString('base64url')}`, kind: 'proposal', state: 'waiting', results: [], createdAt: at, updatedAt: at };
    if (!this.write(next)) return { ok: false, code: 'write_failed', message: 'the proposal could not be stored; propose the skill again' };
    return { ok: true, review: next };
  }

  /** Another version of `name` took its place, or the owner archived it: what
   *  waits of that name, but `except`, ends. */
  replaced(botId: string, name: string, except?: string): void {
    for (const r of this.waiting(botId)) if (r.name === name && r.id !== except) this.settle(r.id, 'replaced');
  }

  /** Take back a proposal the owner was never told of. */
  drop(id: string): void {
    const r = this.all.get(id);
    if (r?.state === 'waiting' && !r.cardId && removeQuietly(path.join(this.dir, `${id}.json`))) this.all.delete(id);
  }

  /** The chat line that leads to a waiting proposal; false: not kept. */
  noted(id: string, cardId: string): boolean {
    const r = this.all.get(id);
    return !!r && this.write({ ...r, cardId });
  }

  /** The ended ones that had a line in the chat. */
  endedLines(): SkillReview[] {
    return [...this.all.values()].filter((r) => r.state !== 'waiting' && r.cardId);
  }

  /** Where a skill a window gave to `botId` came from, or null: not given so. */
  originOf(botId: string, name: string, hash: string): NonNullable<SkillReview['origin']> | 'own' | null {
    const r = [...this.all.values()].filter((x) => x.name === name && x.hash === hash && x.results.some((g) => g.ok && g.botId === botId))
      .sort((a, b) => b.updatedAt - a.updatedAt)[0];
    return r ? r.origin ?? 'own' : null;
  }

  /** What waits of `name`, by its hash and version, but `except`. */
  waits(botId: string, name: string, except?: string): { hash: string; version: string } | null {
    return this.waiting(botId).find((r) => r.name === name && r.id !== except) ?? null;
  }

  /** The bot's proposal of that owner message, answered or not. */
  ofOwnerCard(botId: string, cardId: string): SkillReview | null {
    this.sweep();
    return [...this.all.values()].find((r) => r.botId === botId && r.ownerCardId === cardId) ?? null;
  }

  /** What the bot proposed in these turns. */
  askedIn(botId: string, wakeIds: ReadonlySet<string>): SkillReview[] {
    this.sweep();
    return [...this.all.values()].filter((r) => r.kind === 'proposal' && r.botId === botId && r.wakeId !== undefined && wakeIds.has(r.wakeId));
  }

  /** What the owner decided from a window with no proposal behind it. */
  record(r: Pick<SkillReview, 'kind' | 'botId' | 'workspaceId' | 'threadId' | 'name' | 'hash' | 'version' | 'description' | 'results' | 'origin'>): void {
    const at = this.now();
    this.write({ ...r, id: `skr-${randomBytes(9).toString('base64url')}`, reason: '', state: 'decided', createdAt: at, updatedAt: at });
  }

  private waiting(botId: string): SkillReview[] {
    return [...this.all.values()].filter((r) => r.botId === botId && r.state === 'waiting');
  }

  /** The proposals that wait for the owner, for the bot's settings page. */
  list(botId: string): SkillReviewView[] {
    this.sweep();
    return this.waiting(botId).sort((a, b) => a.createdAt - b.createdAt)
      .map((r) => ({ id: r.id, name: r.name, version: r.version, description: redactStoredSecrets(r.description), at: r.createdAt }));
  }

  /** A waiting proposal with its text, or null. One that holds a key stored
   *  since is taken back: its text is neither shown nor kept. */
  open(id: unknown): (SkillReview & { files: SkillFiles }) | null {
    this.sweep();
    const r = typeof id === 'string' ? this.all.get(id) : undefined;
    if (!r || r.state !== 'waiting' || !r.files) return null;
    if (storedKeyIn(r.files)) {
      this.settle(r.id, 'expired');
      return null;
    }
    return r as SkillReview & { files: SkillFiles };
  }

  /** The review ended: its text goes, its record stays for a while (without
   *  a key stored since it was written). */
  settle(id: string, state: Exclude<SkillReview['state'], 'waiting'>, results: SkillWindowResult[] = []): boolean {
    const r = this.all.get(id);
    if (!r || r.state !== 'waiting') return false;
    const rest = { ...r, description: redactStoredSecrets(r.description), reason: redactStoredSecrets(r.reason), ...(r.asked !== undefined ? { asked: redactStoredSecrets(r.asked) } : {}), ...(r.partly ? { partly: r.partly.map(redactStoredSecrets) } : {}) };
    delete rest.files;
    const done = this.write({ ...rest, state, results, updatedAt: this.now() });
    // The write's backup would still hold the text.
    if (done) try { fs.rmSync(path.join(this.dir, `${id}.json.bak`), { force: true }); } catch { /* replaced by the next write */ }
    if (done) this.opts.ended?.(this.all.get(id) as Stored);
    return done;
  }

  /** The bot was deleted: what it proposed goes; what another bot got from it
   *  stays on record for as long as any (originOf). */
  removeBot(botId: string): void {
    for (const r of [...this.all.values()]) {
      if (r.botId === botId && !r.results.some((x) => x.ok && x.botId !== botId) && removeQuietly(path.join(this.dir, `${r.id}.json`))) this.all.delete(r.id);
    }
  }

  botIds(): string[] {
    return [...new Set([...this.all.values()].map((r) => r.botId))];
  }

  private sweep(): void {
    const at = this.now();
    for (const r of [...this.all.values()]) {
      if (r.state === 'waiting') {
        if (at - r.createdAt >= SKILL_WINDOW_LIMITS.WAITING_TTL_MS) this.settle(r.id, 'expired');
      } else if (at - r.updatedAt >= SKILL_WINDOW_LIMITS.RETAIN_MS && removeQuietly(path.join(this.dir, `${r.id}.json`))) this.all.delete(r.id);
    }
  }
}

export type SkillOrigin = 'own' | 'outside' | 'unknown';

/** Where the text each bot has of a skill came from, set as it is approved.
 *  An approval's own record goes after a while; this stays as long as the
 *  bot. In a file of its own: an older wmux drops fields it does not know. */
export class SkillOriginStore {
  private readonly file: string;
  private readonly bots = new Map<string, Record<string, { hash: string; origin: SkillOrigin }>>();
  private readonly writable: boolean = true;

  constructor(opts: { wmuxDir: string }) {
    this.file = path.join(opts.wmuxDir, 'factory', 'skill-origins.json');
    try {
      const got = readVersionedFile(this.file, FILE_VERSION)?.bots;
      for (const [id, v] of Object.entries(got && typeof got === 'object' ? got : {})) {
        if (!BOT_ID_RE.test(id) || !v || typeof v !== 'object') continue;
        const kept = Object.entries(v as Record<string, { hash?: unknown; origin?: unknown } | null>).filter(([n, o]) => SKILL_NAME_RE.test(n) && typeof o?.hash === 'string' && ['own', 'outside', 'unknown'].includes(o.origin as string));
        this.bots.set(id, Object.fromEntries(kept) as Record<string, { hash: string; origin: SkillOrigin }>);
      }
    } catch (err) {
      // Damaged or from a newer wmux: never written over.
      this.writable = false;
      console.warn(`[factory] skill origins not read: ${String(err)}`);
    }
  }

  get(botId: string, name: string, hash: string): SkillOrigin | null {
    const o = this.bots.get(botId);
    return o && Object.hasOwn(o, name) && o[name].hash === hash ? o[name].origin : null;
  }

  set(botId: string, name: string, hash: string, origin: SkillOrigin): void {
    if (this.get(botId, name, hash) === origin) return;
    this.bots.set(botId, { ...this.bots.get(botId), [name]: { hash, origin } });
    this.save();
  }

  removeBot(botId: string): void {
    if (this.bots.delete(botId)) this.save();
  }

  botIds(): string[] {
    return [...this.bots.keys()];
  }

  private save(): void {
    if (!this.writable) return;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      atomicWriteJSONSync(this.file, { version: FILE_VERSION, bots: Object.fromEntries(this.bots) });
    } catch (err) {
      console.warn(`[factory] skill origins not written: ${String(err)}`);
    }
  }
}

/** What an approved text counts as: `direct` where it came from itself, and
 *  `before` that of the version it is a change of. A change keeps the mark. */
export function originAfter(direct: SkillOrigin, before: SkillOrigin | null): SkillOrigin {
  return direct === 'outside' || before === 'outside' ? 'outside' : direct === 'unknown' || before === 'unknown' ? 'unknown' : 'own';
}

/** BotSkillStore's `approved`: the mark of the version now approved.
 *  `shipped`: a text that comes with wmux, which is a change of none. */
export function noteSkillOrigin(origins: SkillOriginStore, recorded: (botId: string, name: string, hash: string) => SkillOrigin | null, shipped: (name: string, hash: string) => boolean = () => false) {
  const known = (botId: string, name: string, hash: string): SkillOrigin => origins.get(botId, name, hash) ?? recorded(botId, name, hash) ?? 'unknown';
  return (e: { botId: string; name: string; hash: string; before: string | null } & SkillTextFrom): void => {
    if (shipped(e.name, e.hash)) { origins.set(e.botId, e.name, e.hash, 'own'); return; }
    const direct = e.from ?? known(e.botId, e.name, e.hash);
    origins.set(e.botId, e.name, e.hash, originAfter(direct, e.before && !e.whole ? known(e.botId, e.name, e.before) : null));
  };
}

export interface EarlierSkill {
  name: string;
  hash: string;
  version: string;
  /** When the owner approved it. */
  at: number;
  /** The hash of the version that took its place: the step back is from
   *  that one only. */
  replacedBy: string;
  /** Where its text came from, as known when it was replaced. */
  origin?: SkillWindowView['origin'];
  files: SkillFiles;
}

/** Per bot and skill, the approved version before the one it has now. */
export class EarlierSkillStore {
  private readonly dir: string;
  /** Read once per bot: the settings page asks on every bot event. */
  private readonly read = new Map<string, EarlierSkill[]>();

  constructor(private readonly opts: { wmuxDir: string; originOf?: (botId: string, name: string, hash: string) => SkillWindowView['origin'] }) {
    this.dir = path.join(opts.wmuxDir, 'factory', 'skill-earlier');
  }

  private file(botId: string): string {
    return path.join(this.dir, `${botId}.json`);
  }

  /** What is kept for `botId`; one that holds a key stored since, or whose
   *  text is not the one that was approved, is dropped from the file. */
  list(botId: string): EarlierSkill[] {
    return this.load(botId) ?? [];
  }

  /** `list`, or null when the file is there and cannot be read: it is then
   *  never written over. */
  private load(botId: string): EarlierSkill[] | null {
    if (!BOT_ID_RE.test(botId)) return [];
    const known = this.read.get(botId);
    let raw: unknown[] = known ?? [];
    if (!known) try {
      const v = readVersionedFile(this.file(botId), FILE_VERSION)?.skills;
      raw = Array.isArray(v) ? v : [];
    } catch {
      return null;
    }
    const kept = raw.filter((x): x is EarlierSkill => {
      const e = x as EarlierSkill | null;
      return !!e && typeof e.name === 'string' && SKILL_NAME_RE.test(e.name) && typeof e.version === 'string' && Number.isSafeInteger(e.at) && typeof e.replacedBy === 'string'
        && isFiles(e.files) && skillHash(e.files) === e.hash && !storedKeyIn(e.files);
    });
    if (kept.length !== raw.length) this.write(botId, kept);
    this.read.set(botId, kept);
    return kept;
  }

  /** Which skills have one, without their text or its checks. */
  info(botId: string): Array<{ name: string; version: string; at: number; replacedBy: string }> {
    const known = this.read.get(botId);
    return (known && !known.some((e) => storedKeyIn(e.files)) ? known : this.list(botId)).map((e) => ({ name: e.name, version: e.version, at: e.at, replacedBy: e.replacedBy }));
  }

  /** Keep `e` in place of the one kept before; the oldest go when the bot's
   *  are over the limit together. False when it could not be written. */
  keep(botId: string, made: Omit<EarlierSkill, 'origin'>): boolean {
    const origin = this.opts.originOf?.(botId, made.name, made.hash);
    const e: EarlierSkill = { ...made, ...(origin ? { origin } : {}) };
    const had = this.load(botId);
    if (!had || !BOT_ID_RE.test(botId) || storedKeyIn(e.files)) return false;
    const next = [...had.filter((x) => x.name !== e.name), e];
    const size = (): number => Buffer.byteLength(JSON.stringify(next), 'utf8');
    while (next.length > 1 && size() > SKILL_WINDOW_LIMITS.EARLIER_BYTES_PER_BOT) next.shift();
    return this.write(botId, next);
  }

  /** The version replaced now could not be kept: an older one is no longer
   *  the one before. */
  drop(botId: string, name: string): void {
    const had = this.load(botId);
    if (had?.some((x) => x.name === name)) this.write(botId, had.filter((x) => x.name !== name));
  }

  removeBot(botId: string): boolean {
    this.read.delete(botId);
    return BOT_ID_RE.test(botId) && removeQuietly(this.file(botId));
  }

  botIds(): string[] {
    try {
      return fs.readdirSync(this.dir).map((n) => n.replace(/\.json(\.bak)?$/, '')).filter((n) => BOT_ID_RE.test(n));
    } catch {
      return [];
    }
  }

  private write(botId: string, skills: EarlierSkill[]): boolean {
    try {
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      atomicWriteJSONSync(this.file(botId), { version: FILE_VERSION, skills });
      // The write's backup would still hold what was dropped.
      fs.rmSync(`${this.file(botId)}.bak`, { force: true });
      this.read.set(botId, skills);
      return true;
    } catch (err) {
      console.warn(`[factory] the earlier skill versions of ${botId} not written: ${String(err)}`);
      return false;
    }
  }
}

let reviews: SkillReviewStore | null = null;
/** The running store of long proposals (skill.rpc.ts starts it). */
export function getSkillReviews(): SkillReviewStore | null {
  return reviews;
}
export function setSkillReviews(store: SkillReviewStore | null): void {
  reviews = store;
}

/** What one open window holds in main: the text it shows, and per bot the
 *  hash of the version it had when shown (null: none). */
export interface HeldSkillWindow {
  kind: SkillReview['kind'] | 'library';
  reviewId?: string;
  botId: string;
  name: string;
  hash: string;
  version: string;
  description: string;
  files: SkillFiles;
  bases: ReadonlyMap<string, string | null>;
  /** Per bot, the hash of its own waiting proposal as the window named it. */
  waits: ReadonlyMap<string, string>;
  origin?: SkillReview['origin'];
}

/** One-use tokens, each for the window (webContents id) that opened it. */
export class SkillWindowTokens {
  private readonly held = new Map<string, { win: HeldSkillWindow; sender: number; expiresAt: number }>();
  constructor(private readonly now: () => number = Date.now) {}

  hold(win: HeldSkillWindow, sender: number): string {
    this.sweep();
    const token = `skw-${randomBytes(18).toString('base64url')}`;
    this.held.set(token, { win, sender, expiresAt: this.now() + SKILL_WINDOW_LIMITS.TOKEN_TTL_MS });
    return token;
  }

  take(token: unknown, sender: number): HeldSkillWindow | null {
    this.sweep();
    const h = typeof token === 'string' ? this.held.get(token) : undefined;
    if (!h || h.sender !== sender) return null;
    this.held.delete(token as string);
    return h.win;
  }

  private sweep(): void {
    const t = this.now();
    for (const [k, h] of this.held) if (h.expiresAt <= t) this.held.delete(k);
  }
}
