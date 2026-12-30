// ─── The owner's window for one skill: open it, and their one press ─────────
//
// The rules between the main window's IPC (pipe/handlers/skill.rpc.ts) and the
// stores (skillReviews.ts, botSkills.ts). Opening reads the exact text and what
// each bot has of that name; the press approves that text for each bot named,
// one result per bot. No pipe method, phone or rule reaches either.

import { isOwnHermesEngine, type BotProfile } from '../../shared/bot';
import { SKILL_WINDOW_LIMITS, type SkillWindowBot, type SkillWindowDecideResult, type SkillWindowLine, type SkillWindowOpenResult, type SkillWindowResult, type SkillWindowView } from '../../shared/botSkill';
import { scanBotText } from '../../shared/botTextScan';
import { dmThreadId, type ThreadId } from '../../shared/room';
import { BOT_EVERYDAY_SKILLS, everydaySkillText, isEverydaySkill } from '../../shared/botEverydaySkills';
import type { BotNoticeInput } from './botNotices';
import { skillFilesDiff, skillHash, skillTextProblem, storedKeyIn, validateSkillProposal, type BotSkillStore, type SkillFiles } from './botSkills';
import { memoryTextThreat } from './memoryGuard';
import { redactStoredSecrets } from './secretRedaction';
import type { SkillLibrary } from './skillLibrary';
import type { EarlierSkillStore, HeldSkillWindow, SkillReviewStore, SkillWindowTokens } from './skillReviews';

export interface SkillWindowDeps {
  store: Pick<BotSkillStore, 'held' | 'lastApproved' | 'approvedText' | 'approveText'>;
  reviews: SkillReviewStore;
  earlier: Pick<EarlierSkillStore, 'list'>;
  /** The owner's own skills. */
  library: () => Pick<SkillLibrary, 'get'> | null;
  tokens: SkillWindowTokens;
  bots: { get(botId: string): BotProfile | null; listEnabled(): BotProfile[] };
  /** A guest workspace: its bots' skills stay in it. */
  guest: (workspaceId: string) => boolean;
  /** Where a bot's text of that hash came from (undefined: from itself). */
  originOf: (botId: string, name: string, hash: string) => SkillWindowView['origin'];
  /** The card of a proposal the press took the place of. */
  withdraw: (approvalId: string) => void;
  changed: (botId: string) => void;
  notice: (n: BotNoticeInput) => void;
  now?: () => number;
}

const no = (error: string): { ok: false; error: string } => ({ ok: false, error });
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {});

/** The text is one that comes with wmux, not only its name: it may be shown
 *  under wmux's title. */
export function isReadyMade(name: string, hash: string): boolean {
  return isEverydaySkill(name) && Object.values(BOT_EVERYDAY_SKILLS[name]).some((content: string) => skillHash({ content, references: [] }) === hash);
}

/** What is shown first when there is no room for all. */
const LINE_ORDER: readonly SkillWindowLine['kind'][] = ['steers', 'pipe-to-shell', 'sends-file', 'sudo'];

/** A command written over several lines, whole on its first one; the others
 *  stay, empty, so that line numbers hold. */
function withLinesJoined(text: string): string[] {
  const rows = text.split('\n');
  for (let i = rows.length - 2; i >= 0; i -= 1) {
    if (!rows[i].endsWith('\\')) continue;
    rows[i] = `${rows[i].slice(0, -1)} ${rows[i + 1]}`;
    rows[i + 1] = '';
  }
  return rows;
}

/** The lines of a text from outside the owner should see first, and how many
 *  more there are: the first of each kind in each file before any repeat, so
 *  that no file's harmless ones hide another's. None named says nothing about
 *  the text: no scan finds every instruction. */
function linesWorthALook(files: SkillFiles): { lines: SkillWindowLine[]; moreLines?: number } {
  const out: SkillWindowLine[] = [];
  const note = (x: SkillWindowLine): void => { if (!out.some((y) => y.file === x.file && y.line === x.line && y.kind === x.kind)) out.push(x); };
  for (const f of [{ name: 'SKILL.md', content: files.content }, ...files.references]) {
    const rows = withLinesJoined(f.content);
    for (const x of scanBotText(rows.join('\n'))) if (x.kind !== 'secret' && x.kind !== 'hidden-unicode') note({ file: f.name, line: x.line, kind: x.kind });
    rows.forEach((text, i) => {
      const threat = memoryTextThreat(text);
      if (threat) note({ file: f.name, line: i + 1, kind: /download/.test(threat) ? 'pipe-to-shell' : 'steers' });
    });
  }
  const sorted = LINE_ORDER.flatMap((kind) => out.filter((x) => x.kind === kind));
  const first = sorted.filter((x) => sorted.find((y) => y.file === x.file && y.kind === x.kind) === x);
  const lines = [...first, ...sorted.filter((x) => !first.includes(x))];
  const more = lines.length - SKILL_WINDOW_LIMITS.LINES_MAX;
  return { lines: lines.slice(0, SKILL_WINDOW_LIMITS.LINES_MAX), ...(more > 0 ? { moreLines: more } : {}) };
}

/** The owner opens the window of one skill. Never throws. */
export function openSkillWindow(deps: SkillWindowDeps, raw: unknown, sender: number): SkillWindowOpenResult {
  try {
    const p = obj(raw);
    let src: { kind: HeldSkillWindow['kind']; botId: string; name: string; files: SkillFiles; hash: string; version: string; description: string; reviewId?: string; reason?: string; asked?: string; maybeSignedIn?: true; partly?: string[]; source?: string; origin?: SkillWindowView['origin'] } | null = null;
    if (p.kind === 'review') {
      const r = deps.reviews.open(p.id);
      if (r) {
        // Its own mark first; a change of a text from outside is one too.
        const has = deps.store.lastApproved(r.botId, r.name);
        src = { kind: 'proposal', botId: r.botId, name: r.name, files: r.files, hash: r.hash, version: r.version, description: r.description, reviewId: r.id, ...(r.asked !== undefined ? { asked: r.asked } : { reason: r.reason }), ...(r.partly ? { partly: r.partly } : {}), ...(r.maybeSignedIn ? { maybeSignedIn: true as const } : {}), origin: r.origin ?? (has ? deps.originOf(r.botId, r.name, has) : undefined) };
      }
    } else if (p.kind === 'library') {
      const s = deps.library()?.get(p.id);
      if (s) src = { kind: 'library', botId: '', name: s.name, files: s.files, hash: s.hash, version: s.version, description: s.description, source: s.source, origin: 'outside' };
    } else if (p.kind === 'ready' && isEverydaySkill(p.name)) {
      const v = validateSkillProposal(p.name, everydaySkillText(p.name, typeof p.locale === 'string' ? p.locale : 'en'), undefined);
      if (v.ok) src = { kind: 'library', botId: '', name: p.name, files: v.files, hash: skillHash(v.files), version: v.version, description: v.description };
    } else if ((p.kind === 'give' || p.kind === 'back') && typeof p.botId === 'string' && typeof p.name === 'string') {
      const { botId, name } = p as { botId: string; name: string };
      if (p.kind === 'give') {
        const v = deps.store.approvedText(botId, name);
        if (v) src = { kind: 'give', botId, name, ...v, origin: deps.originOf(botId, name, v.hash) };
      } else {
        const now = deps.store.held(botId, name).hash;
        const e = deps.earlier.list(botId).find((x) => x.name === name && x.replacedBy === now);
        // Its description is read again with the text (approveText); the
        // window shows the text itself.
        if (e) src = { kind: 'back', botId, name, files: e.files, hash: e.hash, version: e.version, description: '', origin: e.origin };
      }
    }
    if (!src) return no('This skill is no longer there to open.');
    const about = src.kind === 'library' ? null : deps.bots.get(src.botId);
    if (src.kind !== 'library' && (!about || isOwnHermesEngine(about.engine))) return no('This bot takes no skills from wmux.');
    if (storedKeyIn(src.files)) return no('This skill holds the value of a key you stored, so it is not shown.');
    const problem = skillTextProblem(src.files);
    if (problem) return no(`This skill cannot be approved: ${problem}.`);

    const others = src.kind === 'back' || (about && deps.guest(about.workspaceId)) ? [] : deps.bots.listEnabled().filter((b) => b.id !== about?.id && !isOwnHermesEngine(b.engine));
    const bots: SkillWindowBot[] = [];
    const bases = new Map<string, string | null>();
    const waiting = new Map<string, string>();
    for (const b of [...(src.kind === 'give' || !about ? [] : [about]), ...others].slice(0, SKILL_WINDOW_LIMITS.BOTS_MAX)) {
      const has = deps.store.held(b.id, src.name);
      const same = has.hash === src.hash && !has.changed;
      const waits = has.waits ?? deps.reviews.waits(b.id, src.name, src.reviewId);
      bots.push({ botId: b.id, name: b.name, ...(has.version ? { has: has.version } : {}), ...(same ? { same: true as const } : {}), ...(has.changed ? { changed: true as const } : {}), ...(waits && !same ? { waits: waits.version } : {}) });
      if (!same) bases.set(b.id, has.hash);
      if (waits) waiting.set(b.id, waits.hash);
    }
    if (bases.size === 0) return no(src.kind === 'library' ? 'Every bot has this skill already, or there is no bot to give it to.' : src.kind === 'give' ? 'Every other bot has this skill already, or there is no other bot.' : 'The bot has this version already.');
    const before = src.kind === 'give' || src.kind === 'library' ? null : deps.store.approvedText(src.botId, src.name);
    const { reason, asked, partly, source, maybeSignedIn, ...held } = src;
    const leaves = src.kind === 'back' ? deps.store.held(src.botId, src.name).hash : null;
    const stillHave = leaves ? deps.bots.listEnabled().filter((b) => b.id !== src?.botId && deps.store.held(b.id, held.name).hash === leaves).map((b) => b.name) : [];
    const token = deps.tokens.hold({ ...held, bases, waits: waiting }, sender);
    return {
      ok: true,
      window: {
        token, kind: src.kind, botId: src.botId, name: src.name, version: src.version, description: src.description, hash: src.hash,
        ...(source ? { source } : {}),
        ...(isReadyMade(src.name, src.hash) ? { ready: true as const } : {}),
        ...(src.origin ? { origin: src.origin } : {}),
        ...(maybeSignedIn ? { maybeSignedIn } : {}),
        ...(stillHave.length > 0 ? { stillHave } : {}),
        ...(reason ? { reason: redactStoredSecrets(reason) } : {}),
        ...(asked !== undefined ? { asked: redactStoredSecrets(asked) } : {}),
        ...(partly ? { partly: partly.map(redactStoredSecrets) } : {}),
        ...(src.origin === 'outside' ? linesWorthALook(src.files) : {}),
        files: [{ name: 'SKILL.md', content: src.files.content }, ...src.files.references].map((f) => ({ name: f.name, content: f.content, bytes: Buffer.byteLength(f.content, 'utf8') })),
        ...(before ? { diff: redactStoredSecrets(skillFilesDiff(before.files, src.files)) } : {}),
        bots,
      },
    };
  } catch (err) {
    console.warn(`[factory] skill window not opened: ${String(err)}`);
    return no('The request failed.');
  }
}

/** The owner's press. The token is used up whatever comes of it. Never throws. */
export function decideSkillWindow(deps: SkillWindowDeps, raw: unknown, sender: number): SkillWindowDecideResult {
  try {
    const p = obj(raw);
    const win = deps.tokens.take(p.token, sender);
    if (!win) return no('This window was used already, or was open for too long. Open the skill again.');
    if (p.hash !== win.hash) return no('This is not the text the window showed. Open the skill again.');
    const review = win.reviewId ? deps.reviews.open(win.reviewId) : null;
    if (win.reviewId && review?.hash !== win.hash) return no('This proposal no longer waits. Open the skill again.');
    const ids = p.botIds;
    if (!Array.isArray(ids) || ids.length > SKILL_WINDOW_LIMITS.BOTS_MAX || new Set(ids).size !== ids.length) return no('Tick the bots that get this skill.');
    if (p.deny === true) {
      if (!review || ids.length > 0) return no('Only a proposal can be turned down.');
      if (!deps.reviews.settle(review.id, 'denied')) return no('The answer could not be stored. Try again.');
      tell(deps, win, review.botId, review.threadId, `The owner turned down your skill ${win.name} ${win.version}.`, 'Do not propose it again unless the owner says so.');
      deps.changed(review.botId);
      return { ok: true, results: [] };
    }
    if (ids.length === 0 || !ids.every((id) => typeof id === 'string' && win.bases.has(id))) return no('Tick the bots that get this skill.');
    const results: SkillWindowResult[] = [];
    for (const botId of ids as string[]) {
      const bot = deps.bots.get(botId);
      // The rule the window opened with, as of now.
      const about = botId === win.botId ? bot : deps.bots.get(win.botId);
      const takes = !!bot && !isOwnHermesEngine(bot.engine)
        && (botId === win.botId || (bot.enabled && !deps.guest(bot.workspaceId) && (win.kind === 'library' || (!!about && !deps.guest(about.workspaceId)))));
      const waits = takes ? deps.store.held(botId, win.name).waits ?? deps.reviews.waits(botId, win.name, win.reviewId) : null;
      const res = !bot || !takes
        ? { ok: false as const, message: 'this bot is gone or off, or takes no skill from here' }
        : waits && waits.hash !== win.waits.get(botId)
        ? { ok: false as const, message: `it proposed ${win.name} ${waits.version} since this window opened; open the skill again` }
        : deps.store.approveText(botId, win.name, win.files, win.hash, win.bases.get(botId) ?? null, { from: win.origin ?? 'own', ...(win.kind === 'proposal' && botId === win.botId ? {} : { whole: true as const }) });
      results.push(res.ok ? { botId, ok: true } : { botId, ok: false, error: res.message });
      if (!res.ok || !bot) continue;
      if ('replacedApprovalId' in res && res.replacedApprovalId) deps.withdraw(res.replacedApprovalId);
      deps.reviews.replaced(botId, win.name, review?.id);
      const what = `${win.name} ${win.version}`;
      const title = win.kind === 'back' ? `The owner took your skill ${win.name} back to version ${win.version}.`
        : review && botId === review.botId ? `The owner approved your skill ${what}.` : `The owner gave you the skill ${what}.`;
      tell(deps, win, botId, review && botId === review.botId ? review.threadId : dmThreadId(botId), title, 'It is listed in your wakes from now on; read it with skill_read.');
      deps.changed(botId);
    }
    // A proposal ends when its own bot got it; given to others only, it waits.
    if (review && results.some((r) => r.ok && r.botId === review.botId)) deps.reviews.settle(review.id, 'decided', results);
    else {
      // One of the owner's own is recorded with the first bot that got it.
      const botId = win.kind === 'library' ? results.find((r) => r.ok)?.botId ?? '' : win.botId;
      const about = deps.bots.get(botId);
      if (about && results.some((r) => r.ok)) {
        deps.reviews.record({ kind: win.kind === 'back' ? 'back' : 'give', botId, workspaceId: about.workspaceId, threadId: dmThreadId(botId), name: win.name, hash: win.hash, version: win.version, description: win.description, results, ...(win.origin ? { origin: win.origin } : {}) });
      }
    }
    return { ok: true, results };
  } catch (err) {
    console.warn(`[factory] skill window not decided: ${String(err)}`);
    return no('The request failed. Open the skill again to see what each bot has.');
  }
}

/** A bot is told once of the owner's decision about its skill. Best effort. */
function tell(deps: SkillWindowDeps, win: HeldSkillWindow, botId: string, threadId: ThreadId, title: string, body: string): void {
  const bot = deps.bots.get(botId);
  if (!bot) return;
  try {
    deps.notice({ botId, workspaceId: bot.workspaceId, key: `skill-window:${win.name}:${win.hash.slice(0, 16)}:${(deps.now ?? Date.now)()}`, topic: 'approval.decided', title, body, threadId });
  } catch (err) {
    console.warn(`[factory] ${botId} not told of its skill ${win.name}: ${String(err)}`);
  }
}
