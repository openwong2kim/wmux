// Adapted from stablyai/orca@0d01757c8 (src/main/bots/sharing/bot-package-export.ts, src/main/bots/bot-package-apply.ts), MIT
//
// ─── A bot as a file (shared/botPackage.ts) — build, parse, add ─────────────
//
// Export: the bot's profile fields that travel, its approved skill
// versions (hash-checked, never a proposal) written again from their
// vetted front matter, and the names of the connections it gets. It reads
// no notes, no Gmail and Calendar rules, no repository and no key: a key
// anywhere in what would go refuses the export, naming where.
//
// Add from a file: the document parsed safely, then every field through
// the validator its store uses; what fails is left out with a reason (the
// whole file only when the bot part fails). A key refuses the file; other
// scan hits are warnings. The owner's Add creates the bot off in one store
// write, with its triggers and budget and no repository, then offers each
// skill on its own tainted approval card. Nothing is ticked.

import { isDefaultAskers } from '../../shared/botAskers';
import type { BotImportedFrom } from '../../shared/botImportApps';
import { randomUUID } from 'node:crypto';
import { BOT_TEMPLATES, HERMES_BOT_ENGINE, isHermesEngine, normalizeBotJob, normalizeBotName, type BotEngine, type BotProfile, type BotTemplate } from '../../shared/bot';
import { connectorsForBot, CONNECTOR_NAME_RE, type Connector } from '../../shared/botConnector';
import {
  BOT_PACKAGE_FORMAT,
  BOT_PACKAGE_LIMITS,
  BOT_PACKAGE_VERSION,
  parseBotPackageJson,
  portableTrigger,
  type BotExportPreview,
  type BotImportPreview,
  type BotPackageDoc,
  type BotPackageEngine,
  type BotPackageSkill,
  type BotPackageWarning,
} from '../../shared/botPackage';
import { scanBotText, withoutHiddenText } from '../../shared/botTextScan';
import { botRecipe } from '../../shared/botRecipes';
import { sanitizeBotEngine, sanitizeTriggers, type BotStore } from './botStore';
import { skillHoldsCommand, validateSkillProposal } from './botSkills';
import { workerSkillFile } from './skillFrontmatter';
import { memoryTextThreat } from './memoryGuard';
import { parseBotAvatar } from './botAvatar';

// ── Export ──────────────────────────────────────────────────────────────────

/** The engine as it travels: Claude (its model and effort when valid) or
 *  the managed Hermes preset; anything else travels as Claude and is
 *  listed as not included. Pure. */
export function portableEngine(engine: BotEngine): { engine: BotPackageEngine; dropped: boolean } {
  if (engine.kind === 'claude-sdk') return { engine: { kind: 'claude-sdk', ...(engine.model ? { model: engine.model } : {}), ...(engine.effort ? { effort: engine.effort } : {}) }, dropped: false };
  if (isHermesEngine(engine) && engine.kind === 'acp' && (engine.mode ?? 'managed') === 'managed') return { engine: { kind: 'hermes-managed' }, dropped: false };
  return { engine: { kind: 'claude-sdk' }, dropped: true };
}

/** A key in `text`, as the refusal names it, or null. Pure. */
function keyIn(text: string, where: string, storedSecret?: (text: string) => boolean): string | null {
  return scanBotText(text).some((f) => f.kind === 'secret') || storedSecret?.(text) ? `${where} holds a key or a saved secret; remove it, then export again.` : null;
}

/** The document an export writes, and what its preview shows; or why it
 *  cannot be exported. Pure. */
export function buildBotPackage(
  bot: Pick<BotProfile, 'id' | 'name' | 'job' | 'template' | 'engine' | 'triggers' | 'budget' | 'recipe' | 'avatar' | 'workerAgent' | 'googleRules' | 'repo' | 'askers'>,
  skills: ReadonlyArray<{ name: string; files: { content: string; references: ReadonlyArray<{ name: string; content: string }> } }>,
  library: readonly Connector[],
  checks: { cardFits?: (files: { content: string; references: Array<{ name: string; content: string }> }) => boolean; storedSecret?: (text: string) => boolean } = {},
): { ok: true; doc: BotPackageDoc; preview: BotExportPreview } | { ok: false; preview: BotExportPreview } {
  const notIncluded: string[] = [];
  const { engine, dropped } = portableEngine(bot.engine);
  if (dropped) notIncluded.push('Its engine (it travels as Claude)');
  if (bot.workerAgent) notIncluded.push("Its workers' engine");
  if (bot.repo) notIncluded.push('Its repository');
  if (bot.googleRules?.length) notIncluded.push('Its Gmail and Calendar rules');
  // A bot added from the file follows the trusted authors.
  if (!isDefaultAskers(bot.askers)) notIncluded.push('Who can ask it (a bot added from the file follows the trusted authors)');
  notIncluded.push('Its notes and conversations');
  notIncluded.push('Its limits (a bot added from the file takes the defaults)');
  const outSkills: BotPackageSkill[] = [];
  for (const s of skills) {
    const skill = workerSkillFile(s.files.content);
    if (skill === null) {
      notIncluded.push(`The skill ${s.name} (its SKILL.md cannot be read safely)`);
      continue;
    }
    // What an import would drop is left out here, so the file holds what arrives.
    const files = { content: withoutHiddenText(skill), references: s.files.references.map((r) => ({ name: r.name, content: withoutHiddenText(r.content) })) };
    if (skillHoldsCommand(files)) {
      notIncluded.push(`The skill ${s.name} (it holds an inline command)`);
      continue;
    }
    if (outSkills.length >= BOT_PACKAGE_LIMITS.SKILLS) {
      notIncluded.push(`The skill ${s.name} (a bot added from a file takes at most ${BOT_PACKAGE_LIMITS.SKILLS})`);
      continue;
    }
    if (checks.cardFits && !checks.cardFits(files)) {
      notIncluded.push(`The skill ${s.name} (too big for an approval card)`);
      continue;
    }
    outSkills.push({ name: s.name, skill: files.content, references: files.references.map((r) => ({ name: r.name, text: r.content })) });
  }
  const connections = [...new Set(connectorsForBot(library, bot.id).map((c) => c.name).filter((n) => CONNECTOR_NAME_RE.test(n)))].slice(0, BOT_PACKAGE_LIMITS.CONNECTIONS);
  const job = bot.job ? withoutHiddenText(bot.job) : undefined;
  const doc: BotPackageDoc = {
    format: BOT_PACKAGE_FORMAT,
    version: BOT_PACKAGE_VERSION,
    bot: {
      name: withoutHiddenText(bot.name),
      ...(job ? { job } : {}),
      template: bot.template ?? 'custom',
      engine,
      triggers: bot.triggers.map(portableTrigger),
      ...(bot.recipe ? { recipe: bot.recipe } : {}),
    },
    ...(bot.avatar ? { avatar: bot.avatar } : {}),
    skills: outSkills,
    ...(connections.length > 0 ? { connections } : {}),
  };
  const preview: BotExportPreview = {
    name: doc.bot.name,
    ...(job ? { job } : {}),
    triggers: doc.bot.triggers.length,
    avatar: !!doc.avatar,
    skills: outSkills.map((s) => s.name),
    connections,
    notIncluded,
  };
  const sec = checks.storedSecret;
  const labels = doc.bot.triggers.flatMap((t) => t.filter?.labelsAny ?? []);
  const model = doc.bot.engine.kind === 'claude-sdk' ? doc.bot.engine.model : undefined;
  const text = `${JSON.stringify(doc, null, 2)}\n`;
  const refusal = keyIn(doc.bot.name, 'Its name', sec)
    ?? labels.map((l) => keyIn(l, 'A trigger\'s label', sec)).find(Boolean)
    ?? (model ? keyIn(model, 'Its model', sec) : null)
    ?? (job ? keyIn(job, 'Its job', sec) : null)
    ?? outSkills.map((s) => keyIn(s.skill, `The skill ${s.name}`, sec) ?? s.references.map((r) => keyIn(r.text, `The reference ${r.name} of skill ${s.name}`, sec)).find(Boolean) ?? null).find(Boolean)
    // Bytes as written (UTF-8), not characters.
    ?? (Buffer.byteLength(text, 'utf8') > BOT_PACKAGE_LIMITS.BYTES ? 'It is too large for a bot file; archive some skills, then export again.' : null)
    ?? null;
  if (refusal) return { ok: false, preview: { ...preview, refusal } };
  return { ok: true, doc, preview };
}

// ── Add from a file ─────────────────────────────────────────────────────────

const ROOT_KEYS = new Set(['format', 'version', 'bot', 'avatar', 'skills', 'connections']);
const BOT_KEYS = new Set(['name', 'job', 'template', 'engine', 'triggers', 'budget', 'recipe']);

function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** memoryTextThreat of text already cleaned (withoutHiddenText): the joiners
 *  and tags it still holds belong to an emoji or a script, not a threat. */
function instructionIn(cleaned: string): string | null {
  return memoryTextThreat(cleaned.replace(/[\u180e\u200b-\u200d]|[\u{e0000}-\u{e007f}]/gu, ''));
}

/** A parsed file checked field by field: the document as it will be added
 *  and the preview, or why the whole file is refused. `cardFits` says
 *  whether a skill fits its approval card. */
export function readBotPackage(
  text: string,
  fileName: string,
  cardFits: (files: { content: string; references: Array<{ name: string; content: string }> }) => boolean,
): { ok: true; doc: BotPackageDoc; preview: BotImportPreview } | { ok: false; code: 'invalid' | 'refused'; message: string } {
  const raw = parseBotPackageJson(text);
  if (!isObj(raw)) return { ok: false, code: 'invalid', message: 'This is not a wmux bot file, or it is too large.' };
  if (raw.format !== BOT_PACKAGE_FORMAT) return { ok: false, code: 'invalid', message: 'This is not a wmux bot file.' };
  if (typeof raw.version !== 'number' || !Number.isInteger(raw.version)) return { ok: false, code: 'invalid', message: 'This bot file has no version.' };
  if (raw.version > BOT_PACKAGE_VERSION) return { ok: false, code: 'invalid', message: 'This bot file was made by a newer wmux; update wmux to add it.' };
  if (raw.version !== BOT_PACKAGE_VERSION) return { ok: false, code: 'invalid', message: 'This bot file\'s version is not one wmux reads.' };
  const notIncluded = Object.keys(raw).filter((k) => !ROOT_KEYS.has(k)).map((k) => `"${k}" (not known to this wmux)`);
  const b = raw.bot;
  if (!isObj(b)) return { ok: false, code: 'invalid', message: 'This bot file has no bot in it.' };
  notIncluded.push(...Object.keys(b).filter((k) => !BOT_KEYS.has(k)).map((k) => `The bot's "${k}" (not known to this wmux)`));
  const warnings: BotPackageWarning[] = [];
  const scan = (value: string, where: string): string | null => {
    // As written, and as it reads once cleaned (a soft hyphen is taken out).
    const flags = scanBotText(value);
    for (const f of scanBotText(value.replaceAll('\u00ad', ''))) if (!flags.some((x) => x.kind === f.kind && x.line === f.line)) flags.push(f);
    for (const f of flags) {
      if (f.kind === 'secret') return `${where} holds a key, so this file is not added.`;
      warnings.push({ where, kind: f.kind, line: f.line });
    }
    return null;
  };
  const name = typeof b.name === 'string' ? normalizeBotName(withoutHiddenText(b.name)) : undefined;
  if (!name) return { ok: false, code: 'invalid', message: 'The bot in this file has no valid name.' };
  const nameKey = scan(name, 'name');
  if (nameKey) return { ok: false, code: 'refused', message: nameKey };
  let job: string | undefined;
  if (b.job !== undefined) {
    job = typeof b.job === 'string' ? normalizeBotJob(b.job) : undefined;
    if (job === undefined) notIncluded.push('Its job (not valid)');
    else {
      const key = scan(job, 'job');
      if (key) return { ok: false, code: 'refused', message: key };
      if (instructionIn(job)) warnings.push({ where: 'job', kind: 'instruction', line: 1 });
      job = withoutHiddenText(job);
    }
  }
  // A coordinator reaches across workspaces: one from a file is added as
  // custom, and the owner can make it a coordinator in its settings.
  const known = typeof b.template === 'string' && (BOT_TEMPLATES as readonly string[]).includes(b.template) ? (b.template as BotTemplate) : null;
  const template: BotTemplate = known && known !== 'coordinator' ? known : 'custom';
  if (b.template !== undefined && template !== b.template) notIncluded.push(known === 'coordinator' ? 'Its coordinator role (it is added as custom)' : 'Its template (not known here; it is added as custom)');
  let engine: BotPackageEngine = { kind: 'claude-sdk' };
  if (isObj(b.engine) && b.engine.kind === 'hermes-managed') engine = { kind: 'hermes-managed' };
  else if (isObj(b.engine) && b.engine.kind === 'claude-sdk') {
    const e: Record<string, unknown> = { kind: 'claude-sdk' };
    if (typeof b.engine.model === 'string') e.model = b.engine.model;
    if (typeof b.engine.effort === 'string') e.effort = b.engine.effort;
    // The store's own engine rule: a model or effort it refuses is left out.
    if (sanitizeBotEngine(e)) engine = e as BotPackageEngine;
    else notIncluded.push('Its model (not one this wmux takes)');
  } else if (b.engine !== undefined) notIncluded.push('Its engine (it is added as Claude)');
  // The store's own rule first, on the triggers as written; then the
  // exporter's repository and bot filters come off.
  const stripped = Array.isArray(b.triggers)
    ? b.triggers.map((t) => {
      if (!isObj(t) || !isObj(t.filter)) return t;
      const { repoKey: _r, botIdNot: _b, ...filter } = t.filter;
      return { ...t, filter };
    })
    : [];
  const checkedTriggers = sanitizeTriggers(stripped);
  if (checkedTriggers === null) return { ok: false, code: 'invalid', message: 'The bot\'s triggers in this file are not valid.' };
  const triggers = checkedTriggers.map(portableTrigger);
  // Its limits never come from a file: the bot takes its template's defaults.
  if (b.budget !== undefined) notIncluded.push('Its limits (the defaults apply)');
  const recipe = typeof b.recipe === 'string' && botRecipe(b.recipe)?.template === template ? b.recipe : undefined;
  if (b.recipe !== undefined && !recipe) notIncluded.push('Its recipe');
  const avatar = raw.avatar === undefined ? undefined : parseBotAvatar(raw.avatar) ?? undefined;
  if (raw.avatar !== undefined && !avatar) notIncluded.push('Its picture (not a valid picture)');

  // A key anywhere refuses the file, before anything is left out.
  const hasKey = (v: unknown): boolean => typeof v === 'string' && scanBotText(v).some((f) => f.kind === 'secret');
  for (const t of triggers) if ((t.filter?.labelsAny ?? []).some(hasKey)) return { ok: false, code: 'refused', message: 'A trigger\'s label holds a key, so this file is not added.' };
  if (hasKey(engine.kind === 'claude-sdk' ? engine.model : undefined)) return { ok: false, code: 'refused', message: 'Its model holds a key, so this file is not added.' };
  for (const s of Array.isArray(raw.skills) ? raw.skills : []) {
    if (!isObj(s)) continue;
    const texts = [s.skill, ...(Array.isArray(s.references) ? s.references.map((r) => (isObj(r) ? r.text : undefined)) : [])];
    if (texts.some(hasKey)) return { ok: false, code: 'refused', message: `The skill ${typeof s.name === 'string' ? withoutHiddenText(s.name).slice(0, 64) : '(unnamed)'} holds a key, so this file is not added.` };
  }

  const skills: BotPackageSkill[] = [];
  const previewSkills: BotImportPreview['skills'] = [];
  const droppedSkills: BotImportPreview['droppedSkills'] = [];
  const seen = new Set<string>();
  for (const s of Array.isArray(raw.skills) ? raw.skills : []) {
    const sName = isObj(s) && typeof s.name === 'string' ? withoutHiddenText(s.name).slice(0, 64) : '(unnamed)';
    if (!isObj(s) || typeof s.skill !== 'string' || (s.references !== undefined && !Array.isArray(s.references))) { droppedSkills.push({ name: sName, why: 'not a valid skill' }); continue; }
    if (seen.has(sName)) { droppedSkills.push({ name: sName, why: 'named twice in the file' }); continue; }
    if (skills.length >= BOT_PACKAGE_LIMITS.SKILLS) { droppedSkills.push({ name: sName, why: `over the ${BOT_PACKAGE_LIMITS.SKILLS} skills one bot can have waiting` }); continue; }
    const rawRefs = (Array.isArray(s.references) ? s.references : []).map((r) => (isObj(r) && typeof r.name === 'string' && typeof r.text === 'string' ? { name: r.name, raw: r.text } : null));
    const refs = rawRefs.map((r) => (r ? { name: r.name, content: withoutHiddenText(r.raw) } : null));
    if (refs.some((r) => r === null)) { droppedSkills.push({ name: sName, why: 'a reference is not valid' }); continue; }
    const content = withoutHiddenText(s.skill);
    const checked = validateSkillProposal(sName, content, refs);
    if (!checked.ok) {
      droppedSkills.push({ name: sName, why: checked.command ? 'it holds an inline command' : 'not a valid skill' });
      continue;
    }
    let key: string | null = scan(s.skill, `skill ${sName}`);
    for (const r of rawRefs as Array<{ name: string; raw: string }>) key ??= scan(r.raw, `skill ${sName} · ${r.name}`);
    if (key) return { ok: false, code: 'refused', message: key };
    if (instructionIn(content)) warnings.push({ where: `skill ${sName}`, kind: 'instruction', line: 1 });
    for (const r of refs as Array<{ name: string; content: string }>) if (instructionIn(r.content)) warnings.push({ where: `skill ${sName} · ${r.name}`, kind: 'instruction', line: 1 });
    if (!cardFits(checked.files)) { droppedSkills.push({ name: sName, why: 'too big for its approval card' }); continue; }
    seen.add(sName);
    skills.push({ name: sName, skill: checked.files.content, references: checked.files.references.map((r) => ({ name: r.name, text: r.content })) });
    previewSkills.push({ name: sName, description: checked.description });
  }
  const connections = Array.isArray(raw.connections)
    ? [...new Set(raw.connections.filter((c): c is string => typeof c === 'string' && CONNECTOR_NAME_RE.test(c)))].slice(0, BOT_PACKAGE_LIMITS.CONNECTIONS)
    : [];
  const doc: BotPackageDoc = {
    format: BOT_PACKAGE_FORMAT,
    version: BOT_PACKAGE_VERSION,
    bot: { name, ...(job ? { job } : {}), template, engine, triggers, ...(recipe ? { recipe } : {}) },
    ...(avatar ? { avatar } : {}),
    skills,
    ...(connections.length > 0 ? { connections } : {}),
  };
  const capped = <X>(xs: X[], more: (n: number) => X): X[] => (xs.length > 20 ? [...xs.slice(0, 20), more(xs.length - 20)] : xs);
  return {
    ok: true,
    doc,
    preview: {
      fileName,
      name,
      ...(job ? { job } : {}),
      template,
      engine,
      triggers,
      ...(avatar ? { avatar } : {}),
      skills: previewSkills,
      droppedSkills: capped(droppedSkills, (n) => ({ name: `${n} more`, why: 'left out as well' })),
      connections,
      notIncluded: capped(notIncluded.map((x) => withoutHiddenText(x).slice(0, 120)), (n) => `${n} more`),
      warnings: warnings.slice(0, 40),
    },
  };
}

/** The store engine a package engine makes. Pure. */
export function engineOfPackage(engine: BotPackageEngine): BotEngine {
  return engine.kind === 'hermes-managed' ? { ...HERMES_BOT_ENGINE } : { kind: 'claude-sdk', ...(engine.model ? { model: engine.model } : {}), ...(engine.effort ? { effort: engine.effort } : {}) };
}

// ── Parsed files waiting for Add ────────────────────────────────────────────

interface Held {
  doc: BotPackageDoc;
  fileName: string;
  /** Brought over from another app (botImportApps.ts). */
  importedFrom?: BotImportedFrom;
  sender: number;
  expiresAt: number;
}

/** Parsed files held in main between the preview and Add: each token
 *  bound to the window that asked, used once, gone after TOKEN_TTL_MS. */
export class BotPackageTokens {
  private readonly held = new Map<string, Held>();
  constructor(private readonly now: () => number = Date.now, private readonly mint: () => string = () => `bpk-${randomUUID()}`) {}

  hold(doc: BotPackageDoc, fileName: string, sender: number, importedFrom?: BotImportedFrom): string {
    this.sweep();
    const token = this.mint();
    this.held.set(token, { doc, fileName, sender, ...(importedFrom ? { importedFrom } : {}), expiresAt: this.now() + BOT_PACKAGE_LIMITS.TOKEN_TTL_MS });
    return token;
  }

  /** The file for `token`, taken (a second take finds nothing), or null
   *  when it is unknown, expired, or asked for from another window. */
  take(token: unknown, sender: number): { doc: BotPackageDoc; fileName: string; importedFrom?: BotImportedFrom } | null {
    this.sweep();
    if (typeof token !== 'string') return null;
    const h = this.held.get(token);
    if (!h || h.sender !== sender) return null;
    this.held.delete(token);
    return { doc: h.doc, fileName: h.fileName, ...(h.importedFrom ? { importedFrom: h.importedFrom } : {}) };
  }

  private sweep(): void {
    const t = this.now();
    for (const [k, h] of this.held) if (h.expiresAt <= t) this.held.delete(k);
  }
}

// ── The owner's Add ─────────────────────────────────────────────────────────

/** Add the bot a parsed file holds to `workspaceId`: one store write, off,
 *  with its triggers and budget, no repository, marked as from a file; then
 *  its skills offered on their cards. A skill that cannot be offered is
 *  counted, not fatal: the bot stays. */
export function addBotFromPackage(
  store: Pick<BotStore, 'create'> | null,
  doc: BotPackageDoc,
  workspaceId: unknown,
  offer: (bot: BotProfile, skills: ReadonlyArray<{ name: string; content: string; references: Array<{ name: string; content: string }> }>) => number,
  /** Switch the new bot off for every connection shared with every bot, so
   *  it gets none until the owner ticks one. False: it could not be done. */
  optOutOfShared: (botId: string) => boolean = () => true,
  /** Take back a bot whose opt-out failed. */
  remove: (botId: string) => void = () => undefined,
  importedFrom?: BotImportedFrom,
): { ok: true; botId: string; skillsOffered: number; skillsTotal: number } | { ok: false; code: string; message: string } {
  if (!store) return { ok: false, code: 'not_started', message: 'The factory is not running.' };
  if (typeof workspaceId !== 'string' || !workspaceId) return { ok: false, code: 'invalid_argument', message: 'Pick a workspace to add the bot to.' };
  const created = store.create({
    workspaceId,
    template: doc.bot.template,
    name: doc.bot.name,
    ...(doc.bot.job ? { job: doc.bot.job } : {}),
    engine: engineOfPackage(doc.bot.engine),
    triggers: doc.bot.triggers,
    ...(doc.bot.recipe ? { recipe: doc.bot.recipe } : {}),
    ...(doc.avatar ? { avatar: doc.avatar } : {}),
    enabled: false,
    fromFile: true,
    ...(importedFrom ? { importedFrom } : {}),
  });
  if (!created.ok) return { ok: false, code: created.code, message: created.message };
  // Before anything else: a bot that could get a shared connection unasked
  // is not kept.
  let opted = false;
  try {
    opted = optOutOfShared(created.bot.id);
  } catch {
    opted = false;
  }
  if (!opted) {
    remove(created.bot.id);
    return { ok: false, code: 'write_failed', message: 'The bot could not be kept off the shared connections, so it was not added.' };
  }
  let skillsOffered = 0;
  try {
    skillsOffered = offer(created.bot, doc.skills.map((sk) => ({ name: sk.name, content: sk.skill, references: sk.references.map((r) => ({ name: r.name, content: r.text })) })));
  } catch (err) {
    console.warn(`[factory] the skills of the bot added from a file (${created.bot.id}) were not offered: ${String(err)}`);
  }
  return { ok: true, botId: created.bot.id, skillsOffered, skillsTotal: doc.skills.length };
}
