// ─── Bot store — `<wmuxDir>/factory/bots.json` ─────────────────────────────
//
// Bot profiles (shared/bot.ts BotProfile) and each bot's budget usage
// (budget.ts), main-owned. `{version:1, bots, usage}`; usage is a sibling map
// keyed by bot id so the profile shape stays the shared contract. Every
// profile field is validated on create/update and again on read: one
// malformed profile on disk is dropped (logged), never half-trusted. A file of
// another version is refused.
//
// A profile's picture (`avatar`) is written only through `create` (from
// Settings' Add bot) and `setAvatar`, both checked by botAvatar.ts; `update`
// refuses it, so the pipe's bot.update never sets one. A picture that fails
// the check on read is dropped and the bot kept; so is a job that fails
// normalizeBotJob, a worker agent (`workerAgent`, optional, owner-set
// through `update`) that fails validateBotWorkerAgent. An engine model is
// checked on create/update only (shared/fanoutPreset.ts validateBotBrainModel
// for claude-sdk, validateFanoutModel otherwise); a stored one is kept as
// written, and one that fails the rule is ignored when the bot runs
// (botEngines.ts), never dropped from the file.
//
// A bot's own model and effort are its engine's (`engine.model`/`effort`,
// claude-sdk); its workers' are `workerAgent`. Both are optional, so a
// profile written before the Bots profile could pick them loads unchanged.
// A new bot of a template starts on that template's models
// (shared/bot.ts TEMPLATE_MODEL_DEFAULTS) unless the caller names an engine
// or worker agent; a stored bot is never moved onto them.
//
// Any number of bots, of any template, may share a workspace. A profile
// written before templates gets its template from its role on read
// (shared/bot.ts templateOfRole), and keeps it on the next write; bots.json
// stays version 1. A stored hourly turn cap of 0 is read as no hourly cap
// (BotBudget.maxTurnsPerHour is never 0) and refused on write.
//
// A removed bot leaves a tombstone (`removed`, shared/bot.ts RemovedBot: its
// id, name, role, picture and colour slot), so the cards it wrote keep its
// name and face after a restart. A build without it drops the list on its
// next write; bots.json stays version 1. A tombstone's `clearedAt` (its 1:1
// taken out of the Bots page's Archive) is dropped by an older build on its
// next write, so after a downgrade those 1:1s show in the Archive again.

import { parseImportedFrom } from '../../shared/botImportApps';
import { ASKER_LIMITS, isDefaultAskers, sanitizeBotAskers } from '../../shared/botAskers';
import { sanitizeBotBrowser } from '../../shared/botBrowser';
import { CONNECTED_ACCESS, CONNECTED_FOLDERS_MAX, type ConnectedFolder } from '../../shared/botConnectedFolder';
import { isGoogleFactKind, MAX_GOOGLE_RULES, sanitizeGoogleRules } from '../../shared/googleTriggers';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import {
  BOT_ID_RE,
  BOT_JOB_MAX,
  BOT_NAME_MAX,
  DEFAULT_BOT_BUDGETS,
  TEMPLATE_LEGACY_ROLE,
  TEMPLATE_MODEL_DEFAULTS,
  isBotBinding,
  isBotRole,
  isBotTemplate,
  normalizeBotJob,
  botEngineGatesTools, botWebApart,
  isOwnHermesEngine,
  normalizeBotName,
  storedBotName,
  templateOfRole,
  type BotBudget,
  type BotEngine,
  type BotProfile,
  type BotRole,
  type BotTemplate,
  type BotTrigger,
  type RemovedBot,
  BOTS_MAX,
  BOT_IDENTITY_SLOTS,
  HERMES_BOT_ENGINE,
  MY_HERMES_DEFAULT_PROFILE,
  identityHueIndexes,
  isHermesEngine,
  isHermesProfileName,
  isIdentitySlot,
  myHermesEngine,
  ownHermesProfile,
} from '../../shared/bot';
import { CLAUDE_EFFORT_LEVELS } from '../../shared/claudeModels';
import { isFactKind, type FactFilter } from '../../shared/facts';
import { normalizeRepoKey } from '../../shared/repoKey';
import { isOriginPin } from '../../shared/originPin';
import { emptyUsage, noteSent, pruneUsage, sanitizeUsage, SENT_KEEP_MS, type BotUsage } from './budget';
import { createFilePersister, readVersionedFile, type FilePersister } from './versionedFile';
import { LEGACY_TRIAGE_TRIGGERS, LEGACY_VERIFIER_TRIGGERS, defaultTriggers } from './roleDefaults';
import { parseBotAvatar } from './botAvatar';
import { BOT_RECIPE_ID_RE, botRecipe } from '../../shared/botRecipes';
import { validateBotWorkerAgent } from '../../shared/botWorkerAgent';
import { BOT_BRAIN_MODEL_MAX, validateBotBrainModel, validateFanoutModel } from '../../shared/fanoutPreset';
import { ROLE_BINDING_MODEL_MAX } from '../../shared/orchestratorRole';
import { guestWorkspaceBotRefusals, isGuestWorkspace } from './guestWorkspaces';
import type { GuestProvenance } from './wakeTaint';

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

export const BOTS_FILE_VERSION = 1 as const;
/** Removed bots remembered (bots.json `removed`), newest kept. */
export const REMOVED_BOTS_MAX = 64;
const NAME_MAX = BOT_NAME_MAX;
const TRIGGERS_MAX = 32;
const ACP_COMMAND_MAX = 512;
const ACP_ARGS_MAX = 32;
const ACP_ARG_MAX = 512;
const LABEL_MAX = 100;
const BATCH_WINDOW_MAX_MS = 24 * 3_600_000;
const BATCH_MAX = 100;
const EFFORTS: ReadonlySet<string> = new Set(CLAUDE_EFFORT_LEVELS);
/** The refusal for an engine sanitizeBotEngine rejects, with both model rules. */
const ENGINE_MALFORMED = `engine is malformed (a claude-sdk model must be one model id of up to ${BOT_BRAIN_MODEL_MAX} characters: a letter or digit first, then letters, digits and . _ : / @ -, optionally ending in a [variant], so a Bedrock or Vertex id or a model ARN passes; a claude-pty model: a letter or digit first, then letters, digits and . _ : -, up to ${ROLE_BINDING_MODEL_MAX})`;

/** What a store answers to the trigger engine (§14). `listEnabled` leaves
 *  out the bots of guest workspaces (and of a workspace that cannot be
 *  told): a reader that is to see them asks `listEnabledIncludingGuest`,
 *  and is listed with its reason in guestEnumerations.test.ts. */
export interface BotDirectoryApi {
  listEnabled(): BotProfile[];
  listEnabledIncludingGuest?(): BotProfile[];
  get(botId: string): BotProfile | null;
}

/** A directory's enabled bots, guest workspaces' included (a directory
 *  without the method lists them all in `listEnabled`). */
export function enabledBotsIncludingGuest(dir: Pick<BotDirectoryApi, 'listEnabled' | 'listEnabledIncludingGuest'> | null | undefined): BotProfile[] {
  if (!dir) return [];
  return dir.listEnabledIncludingGuest ? dir.listEnabledIncludingGuest() : dir.listEnabled();
}

// ── validation ──────────────────────────────────────────────────────────────

function boundedString(v: unknown, max: number): string | undefined {
  if (typeof v !== 'string') return undefined;
  const t = v.trim();
  return t.length > 0 && t.length <= max ? t : undefined;
}

/** A well-formed engine (a fresh object), or null. On create/update a model
 *  must pass the brain model rule (claude-sdk, validateBotBrainModel) or
 *  fan-out's (validateFanoutModel). On a read (`read: true`) a stored model
 *  string is kept exactly as written, valid or not, so a later write never
 *  drops it from bots.json; the engine factory ignores one that fails the
 *  rule (the bot runs on claude's default) and the profile warns of it. */
export function sanitizeBotEngine(raw: unknown, opts: { read?: boolean } = {}): BotEngine | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const read = opts.read === true;
  const checked = r.model === undefined || read ? undefined : r.kind === 'claude-sdk' ? validateBotBrainModel(r.model) : validateFanoutModel(r.model);
  if (checked && !checked.ok) return null;
  const model = read ? (typeof r.model === 'string' ? r.model : undefined) : checked?.ok ? checked.model : undefined;
  switch (r.kind) {
    case 'claude-sdk': {
      if (r.effort !== undefined && (typeof r.effort !== 'string' || !EFFORTS.has(r.effort))) return null;
      return {
        kind: 'claude-sdk',
        ...(model !== undefined ? { model } : {}),
        ...(typeof r.effort === 'string' ? { effort: r.effort } : {}),
      };
    }
    case 'claude-pty':
      return { kind: 'claude-pty', ...(model !== undefined ? { model } : {}) };
    case 'acp': {
      const command = boundedString(r.command, ACP_COMMAND_MAX);
      if (!command || !Array.isArray(r.args) || r.args.length > ACP_ARGS_MAX) return null;
      if (!r.args.every((a) => typeof a === 'string' && a.length <= ACP_ARG_MAX)) return null;
      // The Hermes preset: an unknown preset is a plain ACP command (refused
      // outside test builds); a missing or unknown mode reads as managed.
      // `own` keeps its profile: a malformed one is refused on a write and
      // reads as managed (never another profile than the one picked).
      if (r.preset === 'hermes') {
        if (r.mode === 'own') {
          const profile = r.profile === undefined ? MY_HERMES_DEFAULT_PROFILE : r.profile;
          if (isHermesProfileName(profile)) return myHermesEngine(profile);
          if (!read) return null;
        }
        return { kind: 'acp', command, args: [...(r.args as string[])], preset: 'hermes', mode: 'managed' };
      }
      return { kind: 'acp', command, args: [...(r.args as string[])] };
    }
    default:
      return null;
  }
}

function sanitizeFilter(raw: unknown): FactFilter | null {
  if (raw === undefined) return {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const out: FactFilter = {};
  if (r.labelsAny !== undefined) {
    if (!Array.isArray(r.labelsAny) || !r.labelsAny.every((l) => boundedString(l, LABEL_MAX) !== undefined)) return null;
    out.labelsAny = (r.labelsAny as string[]).map((l) => l.trim()).slice(0, 20);
  }
  if (r.authorTrusted !== undefined) {
    if (typeof r.authorTrusted !== 'boolean') return null;
    out.authorTrusted = r.authorTrusted;
  }
  if (r.repoKey !== undefined) {
    const repoKey = normalizeRepoKey(r.repoKey);
    if (!repoKey) return null;
    out.repoKey = repoKey;
  }
  if (r.botIdNot !== undefined) {
    if (typeof r.botIdNot !== 'string' || !BOT_ID_RE.test(r.botIdNot)) return null;
    out.botIdNot = r.botIdNot;
  }
  return out;
}

/** Why a bot on `engine` may not hold a grant to ask it, or null. Pure. */
export function askerGrantRefusal(engine: BotEngine | undefined): string | null {
  if (isOwnHermesEngine(engine)) return 'a bot on your own Hermes takes no wake but yours, so no one else can be let ask it';
  if (!botEngineGatesTools(engine)) return 'only a bot on an engine that holds its tools back for outside messages (Claude SDK) can let others ask it';
  return null;
}

/** Well-formed triggers (fresh objects), or null when any one is malformed.
 *  A profile's triggers never name a Google kind (those wake only through
 *  googleRules); a queued wake's trigger may (`wake`). */
export function sanitizeTriggers(raw: unknown, opts: { wake?: boolean } = {}): BotTrigger[] | null {
  if (!Array.isArray(raw) || raw.length > TRIGGERS_MAX) return null;
  const out: BotTrigger[] = [];
  for (const t of raw) {
    if (!t || typeof t !== 'object' || Array.isArray(t)) return null;
    const r = t as Record<string, unknown>;
    // A Google kind wakes only through the bot's own rules (googleRules).
    if (!isFactKind(r.kind) || (!opts.wake && (isGoogleFactKind(r.kind) || r.kind === 'mention.received'))) return null;
    const filter = sanitizeFilter(r.filter);
    if (!filter) return null;
    const trigger: BotTrigger = { kind: r.kind };
    if (Object.keys(filter).length > 0) trigger.filter = filter;
    if (r.batch !== undefined) {
      const b = r.batch as Record<string, unknown> | null;
      if (
        !b || typeof b !== 'object'
        || !Number.isInteger(b.windowMs) || (b.windowMs as number) < 0 || (b.windowMs as number) > BATCH_WINDOW_MAX_MS
        || !Number.isInteger(b.max) || (b.max as number) < 1 || (b.max as number) > BATCH_MAX
      ) {
        return null;
      }
      trigger.batch = { windowMs: b.windowMs as number, max: b.max as number };
    }
    out.push(trigger);
  }
  return out;
}

const BUDGET_CAPS: Readonly<Record<keyof BotBudget, number>> = {
  maxTurnsPerHour: 120,
  maxTurnsPerDay: 1_000,
  maxConcurrentWorkers: 8,
  maxWorkerHoursPerDay: 48,
  turnTimeoutMs: 3_600_000,
};

/** `base` with the well-formed fields of `raw` applied, or null when a given
 *  field is malformed. On a write (`read: false`) an hourly cap of 0 is
 *  malformed and `maxTurnsPerHour: null` removes the cap; on a read a stored
 *  0 is taken as no hourly cap. */
export function sanitizeBudget(raw: unknown, base: BotBudget, opts: { read?: boolean } = {}): BotBudget | null {
  if (raw === undefined) return { ...base };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const out: BotBudget = { ...base };
  for (const key of Object.keys(BUDGET_CAPS) as (keyof BotBudget)[]) {
    if (r[key] === undefined) continue;
    const v = r[key];
    if (key === 'maxTurnsPerHour' && (v === null || (opts.read === true && v === 0))) {
      if (v === null && opts.read === true) return null;
      delete out.maxTurnsPerHour;
      continue;
    }
    const min = key === 'turnTimeoutMs' ? 10_000 : key === 'maxTurnsPerHour' ? 1 : 0;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > BUDGET_CAPS[key]) return null;
    if (key !== 'maxWorkerHoursPerDay' && !Number.isInteger(v)) return null;
    out[key] = v;
  }
  return out;
}

function sanitizeRepo(raw: unknown): BotProfile['repo'] | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  // `owner/repo` or `host/owner/repo`, stored in the one canonical form.
  const repoKey = normalizeRepoKey(r.repoKey);
  if (!repoKey) return null;
  if (typeof r.repoPath !== 'string' || r.repoPath.length > 4096 || !path.isAbsolute(r.repoPath)) return null;
  return { repoKey, repoPath: path.normalize(r.repoPath), ...(isOriginPin(r.originPin) ? { originPin: r.originPin } : {}) };
}

/** A stored work folder; one that cannot be read is dropped (a new one is
 *  made, never the old one taken over). */
function sanitizeFolder(raw: unknown): BotProfile['folder'] | undefined {
  const p = raw && typeof raw === 'object' ? (raw as { path?: unknown }).path : undefined;
  return typeof p === 'string' && p.length <= 4096 && !p.includes('\0') && path.isAbsolute(p) ? { path: path.normalize(p) } : undefined;
}

/** Stored connected folders; one that cannot be read is dropped. */
function sanitizeConnected(raw: unknown): ConnectedFolder[] {
  if (!Array.isArray(raw)) return [];
  const out: ConnectedFolder[] = [];
  for (const v of raw) {
    const f = sanitizeFolder(v);
    if (!f || out.length >= CONNECTED_FOLDERS_MAX || out.some((o) => o.path === f.path)) continue;
    const r = v as Record<string, unknown>;
    out.push({ path: f.path, access: CONNECTED_ACCESS.find((a) => a === r.access) ?? 'read', ...(r.outside === true ? { outside: true as const } : {}), ...(r.noSearch === true ? { noSearch: true as const } : {}) });
  }
  return out;
}

function sanitizeParked(raw: unknown): BotProfile['parked'] | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (r.reason !== 'budget' && r.reason !== 'error' && r.reason !== 'human') return null;
  if (!Number.isSafeInteger(r.at)) return null;
  const until = r.reason === 'error' && Number.isSafeInteger(r.until) ? (r.until as number) : undefined;
  const byStop = r.reason === 'human' && (r.byStop === 'bot' || r.byStop === 'all') ? r.byStop : undefined;
  return { reason: r.reason, at: r.at as number, ...(until !== undefined ? { until } : {}), ...(byStop ? { byStop } : {}) };
}

/** A profile read from disk, fully validated (a fresh object), or null. */
/** A removed bot's tombstone, validated (null: dropped). */
export function parseRemovedBot(raw: unknown): RemovedBot | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.id !== 'string' || !BOT_ID_RE.test(raw.id)) return null;
  if (typeof raw.workspaceId !== 'string' || raw.workspaceId.length === 0 || raw.workspaceId.length > 200) return null;
  if (!isBotRole(raw.role)) return null;
  const name = storedBotName(raw.name);
  if (!name || !Number.isSafeInteger(raw.removedAt)) return null;
  const avatar = raw.avatar === undefined ? null : parseBotAvatar(raw.avatar);
  const hue = Number.isInteger(raw.hue) && (raw.hue as number) >= 0 && (raw.hue as number) < BOT_IDENTITY_SLOTS ? (raw.hue as number) : undefined;
  return {
    id: raw.id,
    workspaceId: raw.workspaceId,
    role: raw.role,
    ...(isBotTemplate(raw.template) ? { template: raw.template } : {}),
    name,
    ...(avatar ? { avatar } : {}),
    ...(hue !== undefined ? { hue } : {}),
    removedAt: raw.removedAt as number,
    ...(Number.isSafeInteger(raw.clearedAt) ? { clearedAt: raw.clearedAt as number } : {}),
  };
}

export function parseBotProfile(raw: unknown): BotProfile | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (r.version !== 1) return null;
  if (typeof r.id !== 'string' || !BOT_ID_RE.test(r.id)) return null;
  if (!isBotRole(r.role)) return null;
  if (!isBotBinding({ workspaceId: r.workspaceId, botId: r.id, role: r.role })) return null;
  const name = boundedString(r.name, NAME_MAX);
  const engine = sanitizeBotEngine(r.engine, { read: true });
  const triggers = sanitizeTriggers(r.triggers);
  const budget = sanitizeBudget(r.budget, DEFAULT_BOT_BUDGETS[r.role], { read: true });
  if (!name || !engine || !triggers || !budget || typeof r.enabled !== 'boolean') return null;
  // A rule this build cannot read (a newer build's shape) is dropped; the
  // others and the bot are kept.
  const googleRules = r.googleRules === undefined ? undefined : sanitizeGoogleRules(r.googleRules, { read: true });
  // A list this build cannot read is read as only the owner: never wider.
  const askers = r.askers === undefined ? undefined : sanitizeBotAskers(r.askers, { read: true }) ?? undefined;
  // Settings this build cannot read are off.
  const browser = sanitizeBotBrowser(r.browser);
  const repo = r.repo === undefined ? undefined : sanitizeRepo(r.repo);
  const parked = r.parked === undefined ? undefined : sanitizeParked(r.parked);
  if (repo === null || parked === null) return null;
  if (!Number.isSafeInteger(r.createdAt) || !Number.isSafeInteger(r.updatedAt)) return null;
  const avatar = r.avatar === undefined ? null : parseBotAvatar(r.avatar);
  // Absent (a profile from before templates): the role's template. Present
  // but not a template: Custom, which grants nothing beyond the shared set.
  const template: BotTemplate = r.template === undefined ? templateOfRole(r.role) : isBotTemplate(r.template) ? r.template : 'custom';
  const job = normalizeBotJob(r.job);
  // What the workers run on: kept when it still validates, dropped (the bot
  // kept, on the presets' engine) otherwise.
  const workerAgent = r.workerAgent === undefined ? undefined : validateBotWorkerAgent(r.workerAgent);
  return {
    version: 1,
    id: r.id,
    workspaceId: r.workspaceId as string,
    role: r.role,
    template,
    // A recipe id this build does not know is kept (a newer build wrote it,
    // and a save here must not erase it); the profile just does not show it.
    ...(typeof r.recipe === 'string' && BOT_RECIPE_ID_RE.test(r.recipe) ? { recipe: r.recipe } : {}),
    name,
    ...(job ? { job } : {}),
    engine,
    ...(workerAgent?.ok ? { workerAgent: workerAgent.value } : {}),
    triggers,
    budget,
    ...(repo ? { repo } : {}),
    ...(sanitizeFolder(r.folder) ? { folder: sanitizeFolder(r.folder) } : {}),
    ...(sanitizeConnected(r.connected).length > 0 ? { connected: sanitizeConnected(r.connected) } : {}),
    ...(r.keptFromSearch === true || sanitizeConnected(r.connected).some((f) => f.noSearch) ? { keptFromSearch: true as const } : {}),
    ...(avatar ? { avatar } : {}),
    ...(isIdentitySlot(r.hue) ? { hue: r.hue } : {}),
    enabled: r.enabled,
    ...(r.firstRun === true ? { firstRun: true as const } : {}),
    ...(r.fromFile === true && r.enabled === false ? { fromFile: true as const } : {}),
    ...(parseImportedFrom(r.importedFrom) ? { importedFrom: parseImportedFrom(r.importedFrom)! } : {}),
    ...(parked ? { parked } : {}),
    ...(googleRules?.length ? { googleRules } : {}),
    ...(askers && !isDefaultAskers(askers) ? { askers } : {}),
    ...(browser ? { browser } : {}),
    ...(r.web === true ? { web: true as const } : {}),
    createdAt: r.createdAt as number,
    updatedAt: r.updatedAt as number,
  };
}

/** The default engine with the template's own model (TEMPLATE_MODEL_DEFAULTS
 *  `brain`) when it is claude-sdk and names no model itself. Pure. */
function withTemplateBrain(engine: BotEngine | null, template: BotTemplate): BotEngine | null {
  const brain = TEMPLATE_MODEL_DEFAULTS[template]?.brain;
  if (!engine || !brain || engine.kind !== 'claude-sdk' || engine.model) return engine;
  return { ...engine, model: brain.model };
}

/** The refusal when the owner's Hermes `profile` is taken by `holder`. Pure. */
export function myHermesInUseMessage(holder: string, profile: string): string {
  const where = profile === MY_HERMES_DEFAULT_PROFILE ? '~/.hermes' : `the Hermes profile ${profile}`;
  return `${holder} already uses ${where}. One bot can use a Hermes profile at a time; switch ${holder} to another engine first.`;
}

function copyProfile(p: BotProfile): BotProfile {
  return parseBotProfile(JSON.parse(JSON.stringify(p))) as BotProfile;
}

/** The default name of a bot created with a legacy role and no name. */
const DEFAULT_NAMES: Readonly<Record<BotRole, string>> = {
  lead: 'Lead',
  triage: 'Triage',
  verifier: 'Verifier',
  maintainer: 'Maintainer',
  moa: 'Coordinator',
};

/** The default name of a bot created from a template and no name. */
const TEMPLATE_NAMES: Readonly<Record<BotTemplate, string>> = {
  coordinator: 'Coordinator',
  developer: 'Developer',
  reviewer: 'Reviewer',
  issue: 'Issue',
  researcher: 'Researcher',
  custom: 'Bot',
};

/** The hourly turn caps every role was created with before bots lost the
 *  hourly cap. A profile from before templates still on exactly its role's
 *  value never had it changed by the owner, so the store drops it on its
 *  first load (written back with its template); any other cap is kept. */
export const LEGACY_DEFAULT_HOURLY_CAPS: Readonly<Record<BotRole, number>> = {
  lead: 6,
  triage: 6,
  verifier: 12,
  maintainer: 2,
  moa: 12,
};

// ── store ───────────────────────────────────────────────────────────────────

export type BotStoreRefusal =
  | 'invalid_argument'
  | 'too_many_bots'
  | 'not_found';

export type BotStoreResult = { ok: true; bot: BotProfile } | { ok: false; code: BotStoreRefusal; message: string };

export interface BotCreateInput {
  workspaceId: unknown;
  /** The template (shared/bot.ts BotTemplate); absent = from `role`, else custom. */
  template?: unknown;
  /** Legacy tag; absent = the template's (TEMPLATE_LEGACY_ROLE). */
  role?: unknown;
  name?: unknown;
  /** The job text (normalizeBotJob); absent = none. */
  job?: unknown;
  engine?: unknown;
  /** What its workers run on (validateBotWorkerAgent); absent = the
   *  template's default (TEMPLATE_MODEL_DEFAULTS), else the presets' engine. */
  workerAgent?: unknown;
  triggers?: unknown;
  budget?: unknown;
  repo?: unknown;
  enabled?: unknown;
  /** Gmail and Calendar rules (update only; null clears them). */
  googleRules?: unknown;
  /** Who can ask (update only; null puts it back to the default). */
  askers?: unknown;
  /** Its browser (update only; null turns it off). */
  browser?: unknown;
  /** Its own web searches, on or off (update only). */
  web?: unknown;
  /** Settings' Add bot only (botCreate.ts); bot.create never passes it. */
  avatar?: unknown;
  /** Add bot's recipe (shared/botRecipes.ts), display only; Add bot only. */
  recipe?: unknown;
  /** The first run's bot (BotProfile.firstRun); the first run only. */
  firstRun?: unknown;
  /** Added from a file (BotProfile.fromFile); botPackage.ts only, with
   *  `enabled: false`. */
  fromFile?: unknown;
  /** Brought over from another app (BotProfile.importedFrom); botImportApps.ts only. */
  importedFrom?: unknown;
}

/** The fields `update` may change (identity — id, workspace, role — never).
 *  `job: null` clears the job, `workerAgent: null` puts the workers back on
 *  the presets' engine; `template` changes what the bot is shown as
 *  and, for the Coordinator, its reads in other workspaces. */
export const BOT_UPDATABLE_FIELDS = ['name', 'job', 'template', 'engine', 'workerAgent', 'triggers', 'budget', 'repo', 'enabled', 'googleRules', 'askers', 'browser', 'web', 'fromFileConfirmed'] as const;

export interface BotStoreOptions {
  now?: () => number;
  newId?: () => string;
  /** Engine for a create that names none (factory settings). */
  defaultEngine?: () => BotEngine;
  /** The host a worker agent is saved for (default: this one). */
  platform?: string;
  /** Whether a workspace is a guest workspace (default isGuestWorkspace). */
  guestWorkspace?: (workspaceId: string) => GuestProvenance;
}

export function botsFilePath(wmuxDir: string): string {
  return path.join(wmuxDir, 'factory', 'bots.json');
}

export class BotStore implements BotDirectoryApi {
  private bots = new Map<string, BotProfile>();
  private usage = new Map<string, BotUsage>();
  private removed: RemovedBot[] = [];
  private readonly persister: FilePersister;
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly defaultEngine: () => BotEngine;
  private readonly platform: string;
  private readonly listeners = new Set<() => void>();
  /** Triage bots moved off the old default triggers by the last load. */
  private migrated: string[] = [];
  /** Bots the last load turned off for breaking a guest workspace's rules. */
  private guestDisabled: Array<{ botId: string; reason: string }> = [];
  private readonly guestWorkspace: (workspaceId: string) => GuestProvenance;

  constructor(private readonly file: string, opts: BotStoreOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.newId = opts.newId ?? (() => `bot-${randomBytes(4).toString('hex')}`);
    this.defaultEngine = opts.defaultEngine ?? (() => ({ kind: 'claude-sdk' }));
    this.platform = opts.platform ?? process.platform;
    this.guestWorkspace = opts.guestWorkspace ?? isGuestWorkspace;
    this.persister = createFilePersister(file, () => this.snapshot());
  }

  /** Read the file (missing → empty). Throws on another version. A triage
   *  or verifier profile still on its role's old default triggers gets the
   *  current defaults (written back); triggers the owner edited are kept as
   *  they are. */
  load(): void {
    const raw = readVersionedFile(this.file, BOTS_FILE_VERSION);
    this.bots.clear();
    this.usage.clear();
    this.removed = [];
    if (!raw) return;
    if (Array.isArray(raw.removed)) {
      for (const entry of raw.removed.slice(-REMOVED_BOTS_MAX)) {
        const r = parseRemovedBot(entry);
        if (r) this.removed.push(r);
      }
    }
    const list = Array.isArray(raw.bots) ? raw.bots : [];
    let migrated = false;
    this.migrated = [];
    this.guestDisabled = [];
    for (const entry of list) {
      const bot = parseBotProfile(entry);
      if (!bot || this.bots.has(bot.id)) {
        console.warn(`[factory] bots.json: dropped a malformed or duplicate bot profile`);
        continue;
      }
      if (bot.role === 'triage' && JSON.stringify(bot.triggers) === JSON.stringify(LEGACY_TRIAGE_TRIGGERS)) {
        bot.triggers = defaultTriggers('triage');
        bot.updatedAt = this.now();
        migrated = true;
        this.migrated.push(bot.id);
      }
      if (bot.role === 'verifier' && JSON.stringify(bot.triggers) === JSON.stringify(LEGACY_VERIFIER_TRIGGERS)) {
        bot.triggers = defaultTriggers('verifier');
        bot.updatedAt = this.now();
        migrated = true;
      }
      // A profile written before templates (no `template` on disk) is
      // written back with the one parseBotProfile derived from its role, and
      // loses its role's old default hourly cap once; a cap on a profile
      // written since is the owner's and stays.
      const legacy = !isRecord(entry) || entry.template === undefined;
      if (legacy && bot.budget.maxTurnsPerHour === LEGACY_DEFAULT_HOURLY_CAPS[bot.role]) {
        delete bot.budget.maxTurnsPerHour;
        bot.updatedAt = this.now();
      }
      if (legacy || entry.template !== bot.template) migrated = true;
      // A bot in a guest workspace that breaks its rules (a hand-edited
      // file, a bot from before the flag) is turned off, not dropped: the
      // owner sees why and fixes it. Only a workspace known to be a guest
      // one: a list that cannot be read changes nothing on disk.
      // One bot per Hermes profile on My Hermes: a later one on a profile
      // another bot holds (a hand-edited or copied file) reads as managed,
      // the same safe fallback an older build takes, and is written back.
      const ownProfile = ownHermesProfile(bot.engine);
      if (ownProfile !== null && this.ownHermesHolder(ownProfile)) {
        bot.engine = { ...HERMES_BOT_ENGINE };
        bot.updatedAt = this.now();
        migrated = true;
        console.warn(`[factory] bots.json: bot ${bot.id} was on My Hermes profile ${ownProfile}, which another bot uses; it is on wmux's Hermes now`);
      }
      const broken = bot.enabled && this.isGuestWs(bot.workspaceId) === true ? guestWorkspaceBotRefusals(bot) : [];
      if (broken.length > 0) {
        bot.enabled = false;
        bot.updatedAt = this.now();
        migrated = true;
        this.guestDisabled.push({ botId: bot.id, reason: broken[0] });
        console.warn(`[factory] bots.json: bot ${bot.id} is off: ${broken[0]}`);
      }
      this.bots.set(bot.id, bot);
    }
    // A profile from before identity slots were stored gets the slot the
    // Bots page computed for it (oldest first, among its workspace's bots),
    // written back once, so no bot's character changes with the upgrade.
    const live = [...this.bots.values()];
    const missing = live.filter((b) => b.hue === undefined);
    if (missing.length > 0) {
      const taken = live.filter((b) => b.hue !== undefined).map((b) => ({ workspaceId: b.workspaceId, index: b.hue as number }));
      for (const [id, hue] of identityHueIndexes(missing, taken)) (this.bots.get(id) as BotProfile).hue = hue;
      migrated = true;
    }
    const usage = raw.usage && typeof raw.usage === 'object' && !Array.isArray(raw.usage)
      ? (raw.usage as Record<string, unknown>)
      : {};
    for (const id of this.bots.keys()) {
      const u = sanitizeUsage(usage[id]);
      this.usage.set(id, u);
      // What it found missing counts as of now, once: written back at once.
      const kept = (usage[id] as { sent?: { lostUpTo?: unknown; webUses?: { from?: unknown } } } | undefined)?.sent;
      if (u.sent?.lostUpTo !== kept?.lostUpTo || u.sent?.webUses?.from !== kept?.webUses?.from) migrated = true;
    }
    if (migrated) void this.persister.schedule(true).catch((err) => console.warn(`[factory] bots.json write failed: ${String(err)}`));
  }

  /** The triage bots the last load moved to the current default triggers. */
  migratedTriageBots(): string[] {
    return [...this.migrated];
  }

  /** The bots the last load turned off for breaking a guest workspace's
   *  rules, with the first rule each broke. */
  guestRuleDisabledBots(): Array<{ botId: string; reason: string }> {
    return this.guestDisabled.map((d) => ({ ...d }));
  }

  private isGuestWs(workspaceId: string): GuestProvenance {
    try {
      return this.guestWorkspace(workspaceId);
    } catch {
      return 'unknown';
    }
  }

  /** Why `next` may not be stored in a guest workspace, or null: an enabled
   *  bot keeps every rule, and no change adds a broken one (a bot turned
   *  off for one can still be fixed one field at a time). A workspace that
   *  cannot be told counts as a guest one. */
  private guestRuleRefusal(next: BotProfile, cur: BotProfile | null): string | null {
    if (this.isGuestWs(next.workspaceId) === false) return null;
    const broken = guestWorkspaceBotRefusals(next);
    if (broken.length === 0) return null;
    if (next.enabled) return broken[0];
    const had = new Set(cur ? guestWorkspaceBotRefusals(cur) : []);
    return broken.find((r) => !had.has(r)) ?? null;
  }

  private snapshot(): unknown {
    const usage: Record<string, BotUsage> = {};
    for (const [id, u] of this.usage) usage[id] = u;
    return { version: BOTS_FILE_VERSION, bots: [...this.bots.values()], usage, ...(this.removed.length > 0 ? { removed: this.removed } : {}) };
  }

  /** Resolves once the current state is on disk. */
  flush(): Promise<void> {
    return this.persister.schedule(true);
  }

  /** A bot itself changed: that save is flushed, so it survives a power
   *  failure. Usage counts, written at every turn, are not (mutateUsage). */
  private changed(): void {
    void this.persister.schedule(true).catch((err) => console.warn(`[factory] bots.json write failed: ${String(err)}`));
    for (const l of [...this.listeners]) {
      try {
        l();
      } catch {
        /* a listener never breaks the store */
      }
    }
  }

  /** Profiles changed (create/update/remove/park). Returns the unsubscribe. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  list(filter: { workspaceId?: string } = {}): BotProfile[] {
    return [...this.bots.values()]
      .filter((b) => !filter.workspaceId || b.workspaceId === filter.workspaceId)
      .map(copyProfile);
  }

  /** The enabled bots outside guest workspaces: closed by default, so a new
   *  reader never reaches across a guest workspace's boundary by accident. */
  /** Every bot, enabled or not, guest workspaces' left out (the mention
   *  watch: handles resolve over all of them, githubMention.ts). */
  listOutsideGuest(): BotProfile[] {
    return [...this.bots.values()].filter((b) => this.isGuestWs(b.workspaceId) === false).map(copyProfile);
  }

  listEnabled(): BotProfile[] {
    return [...this.bots.values()].filter((b) => b.enabled && this.isGuestWs(b.workspaceId) === false).map(copyProfile);
  }

  /** Every enabled bot, guest workspaces' included: for the readers that
   *  run inside one (or are the owner's) and apply the boundary themselves. */
  listEnabledIncludingGuest(): BotProfile[] {
    return [...this.bots.values()].filter((b) => b.enabled).map(copyProfile);
  }

  get(botId: string): BotProfile | null {
    const b = this.bots.get(botId);
    return b ? copyProfile(b) : null;
  }

  /** The bot (on or off) bound to the owner's Hermes `profile` on My
   *  Hermes, other than `exceptBotId`, or null. */
  ownHermesHolder(profile: string, exceptBotId?: string): BotProfile | null {
    for (const b of this.bots.values()) {
      if (b.id !== exceptBotId && ownHermesProfile(b.engine) === profile) return copyProfile(b);
    }
    return null;
  }

  /** The refusal for `engine` on `botId` (null: a new bot) when another bot
   *  holds its My Hermes profile, else null. */
  private ownHermesRefusal(engine: BotEngine, botId: string | null): string | null {
    const profile = ownHermesProfile(engine);
    if (profile === null) return null;
    const holder = this.ownHermesHolder(profile, botId ?? undefined);
    return holder ? myHermesInUseMessage(holder.name, profile) : null;
  }

  create(input: BotCreateInput): BotStoreResult {
    if (input.template !== undefined && !isBotTemplate(input.template)) {
      return refuse('invalid_argument', 'template must be one of coordinator, developer, reviewer, issue, researcher, custom');
    }
    if (input.role !== undefined && !isBotRole(input.role)) return refuse('invalid_argument', 'role must be one of lead, triage, verifier, maintainer, moa');
    const template: BotTemplate = input.template ?? (input.role !== undefined ? templateOfRole(input.role) : 'custom');
    const role: BotRole = input.role ?? TEMPLATE_LEGACY_ROLE[template];
    if (typeof input.workspaceId !== 'string' || !isBotBinding({ workspaceId: input.workspaceId, botId: 'bot-00000000', role })) {
      return refuse('invalid_argument', 'workspaceId must be a workspace id');
    }
    const workspaceId = input.workspaceId;
    if (this.bots.size >= BOTS_MAX) return refuse('too_many_bots', `at most ${BOTS_MAX} bots`);
    const job = input.job === undefined ? undefined : normalizeBotJob(input.job);
    if (input.job !== undefined && job === undefined) return refuse('invalid_argument', `job must be 1-${BOT_JOB_MAX} characters, no control characters but newlines`);
    const fallbackName = input.template === undefined && input.role !== undefined ? DEFAULT_NAMES[role] : TEMPLATE_NAMES[template];
    const name = input.name === undefined ? fallbackName : normalizeBotName(input.name);
    if (!name) return refuse('invalid_argument', `name must be 1-${NAME_MAX} characters, no control characters or slashes`);
    const engine = input.engine === undefined ? withTemplateBrain(sanitizeBotEngine(this.defaultEngine()), template) : sanitizeBotEngine(input.engine);
    if (!engine) return refuse('invalid_argument', ENGINE_MALFORMED);
    const inUse = this.ownHermesRefusal(engine, null);
    if (inUse) return refuse('invalid_argument', inUse);
    let workerAgent = TEMPLATE_MODEL_DEFAULTS[template]?.worker;
    if (input.workerAgent !== undefined) {
      const v = validateBotWorkerAgent(input.workerAgent, this.platform);
      if (!v.ok) return refuse('invalid_argument', v.error);
      workerAgent = v.value;
    }
    // No triggers given: the role's defaults (roleDefaults.ts), so a new bot
    // wakes on its role's facts without the caller spelling them out.
    const triggers = input.triggers === undefined ? defaultTriggers(role) : sanitizeTriggers(input.triggers);
    if (!triggers) return refuse('invalid_argument', 'triggers are malformed');
    const budget = sanitizeBudget(input.budget, DEFAULT_BOT_BUDGETS[role]);
    if (!budget) return refuse('invalid_argument', 'budget is malformed or over its caps');
    const repo = input.repo === undefined ? undefined : sanitizeRepo(input.repo);
    if (repo === null) return refuse('invalid_argument', 'repo must be {repoKey:"owner/repo" or "host/owner/repo", repoPath:<absolute path>}');
    if (input.enabled !== undefined && typeof input.enabled !== 'boolean') return refuse('invalid_argument', 'enabled must be a boolean');
    const avatar = input.avatar === undefined ? undefined : parseBotAvatar(input.avatar);
    if (avatar === null) return refuse('invalid_argument', 'avatar must be a square PNG picture');
    const recipe = input.recipe === undefined ? undefined : botRecipe(input.recipe);
    if (input.recipe !== undefined && !recipe) return refuse('invalid_argument', 'recipe must be one of the bot recipes');
    if (recipe && recipe.template !== template) return refuse('invalid_argument', `the recipe ${recipe.id} makes a ${recipe.template} bot`);
    // Not a removed bot's either: its browser profile may still be going.
    const used = (x: string): boolean => this.bots.has(x) || this.removed.some((r) => r.id === x);
    let id = this.newId();
    for (let i = 0; used(id) && i < 8; i++) id = this.newId();
    if (!BOT_ID_RE.test(id) || used(id)) return refuse('invalid_argument', 'could not mint a bot id');
    const now = this.now();
    // The first slot free among the workspace's live bots, in the spread
    // order; a removed bot's slot is free again.
    const taken = [...this.bots.values()]
      .filter((b) => b.workspaceId === workspaceId && b.hue !== undefined)
      .map((b) => ({ workspaceId, index: b.hue as number }));
    const hue = identityHueIndexes([{ id, createdAt: now, workspaceId }], taken).get(id);
    const bot: BotProfile = {
      version: 1,
      id,
      workspaceId,
      role,
      template,
      ...(recipe ? { recipe: recipe.id } : {}),
      name,
      ...(job ? { job } : {}),
      engine,
      // Search the web is on for a new bot on Claude (botWeb.ts), and what a
      // new one on Hermes reads there is kept apart (webApart.ts); not for one
      // added from a file or another app: its owner turns it on.
      ...((engine.kind === 'claude-sdk' || botWebApart({ engine, web: true })) && input.fromFile !== true && input.importedFrom === undefined ? { web: true as const } : {}),
      ...(workerAgent ? { workerAgent: { ...workerAgent } } : {}),
      triggers,
      budget,
      ...(repo ? { repo } : {}),
      ...(avatar ? { avatar } : {}),
      ...(hue !== undefined ? { hue } : {}),
      enabled: input.enabled ?? true,
      ...(input.firstRun === true ? { firstRun: true as const } : {}),
      ...(input.fromFile === true && input.enabled === false ? { fromFile: true as const } : {}),
      ...(parseImportedFrom(input.importedFrom) ? { importedFrom: parseImportedFrom(input.importedFrom)! } : {}),
      createdAt: now,
      updatedAt: now,
    };
    const guestRule = this.guestRuleRefusal(bot, null);
    if (guestRule) return refuse('invalid_argument', guestRule);
    this.bots.set(id, bot);
    const has = normalizeRepoKey(repo?.repoKey);
    this.usage.set(id, { ...emptyUsage(), sent: { from: now, webUses: { from: now, searches: [], pages: [] }, ...(has ? { repo: { repo: has, from: now } } : {}) } });
    this.changed();
    return { ok: true, bot: copyProfile(bot) };
  }

  /** Change the updatable fields present in `patch`; anything else in it is
   *  refused. `repo: null` clears the repo. */
  update(botId: string, patch: Record<string, unknown>): BotStoreResult {
    const cur = this.bots.get(botId);
    if (!cur) return refuse('not_found', `no bot ${botId}`);
    const extra = Object.keys(patch).filter((k) => !(BOT_UPDATABLE_FIELDS as readonly string[]).includes(k));
    if (extra.length > 0) return refuse('invalid_argument', `cannot update ${extra.join(', ')}`);
    const next: BotProfile = { ...cur };
    if (patch.name !== undefined) {
      const name = normalizeBotName(patch.name);
      if (!name) return refuse('invalid_argument', `name must be 1-${NAME_MAX} characters, no control characters or slashes`);
      next.name = name;
    }
    if (patch.job !== undefined) {
      if (patch.job === null) {
        delete next.job;
      } else {
        const job = normalizeBotJob(patch.job);
        if (!job) return refuse('invalid_argument', `job must be 1-${BOT_JOB_MAX} characters, no control characters but newlines`);
        next.job = job;
      }
    }
    if (patch.template !== undefined) {
      if (!isBotTemplate(patch.template)) return refuse('invalid_argument', 'template must be one of coordinator, developer, reviewer, issue, researcher, custom');
      next.template = patch.template;
    }
    if (patch.engine !== undefined) {
      const engine = sanitizeBotEngine(patch.engine);
      if (!engine) return refuse('invalid_argument', ENGINE_MALFORMED);
      // A stored model that fails the rule cannot be sent back, so a patch
      // without a model keeps it: only picking another model replaces it.
      if (engine.kind === 'claude-sdk' && engine.model === undefined && cur.engine.kind === 'claude-sdk' && cur.engine.model !== undefined && !validateBotBrainModel(cur.engine.model).ok) {
        engine.model = cur.engine.model;
      }
      const inUse = this.ownHermesRefusal(engine, botId);
      if (inUse) return refuse('invalid_argument', inUse);
      next.engine = engine;
      // `web` says two things: on Claude the owner's search switch, on wmux's
      // Hermes that its web use is marked. A bot that moves to Hermes is
      // marked as a new one is; one that leaves it has search off until its
      // owner turns it on.
      const onHermes = (e: BotEngine): boolean => isHermesEngine(e) && !isOwnHermesEngine(e);
      if (!onHermes(cur.engine) && onHermes(engine)) next.web = true;
      else if (onHermes(cur.engine) && !onHermes(engine)) delete next.web;
    }
    if (patch.workerAgent !== undefined) {
      if (patch.workerAgent === null) {
        delete next.workerAgent;
      } else {
        const v = validateBotWorkerAgent(patch.workerAgent, this.platform);
        if (!v.ok) return refuse('invalid_argument', v.error);
        next.workerAgent = v.value;
      }
    }
    if (patch.triggers !== undefined) {
      const triggers = sanitizeTriggers(patch.triggers);
      if (!triggers) return refuse('invalid_argument', 'triggers are malformed');
      next.triggers = triggers;
    }
    if (patch.budget !== undefined) {
      const budget = sanitizeBudget(patch.budget, cur.budget);
      if (!budget) return refuse('invalid_argument', 'budget is malformed or over its caps');
      next.budget = budget;
    }
    if (patch.repo !== undefined) {
      if (patch.repo === null) {
        delete next.repo;
      } else {
        const repo = sanitizeRepo(patch.repo);
        if (!repo) return refuse('invalid_argument', 'repo must be {repoKey:"owner/repo" or "host/owner/repo", repoPath:<absolute path>}');
        next.repo = repo;
      }
    }
    if (patch.enabled !== undefined) {
      if (typeof patch.enabled !== 'boolean') return refuse('invalid_argument', 'enabled must be a boolean');
      // A bot added from a file is turned on only through the confirm that
      // lists what wakes it (BotFirstOnConfirm), which says so.
      if (patch.enabled && cur.fromFile && patch.fromFileConfirmed !== true) return refuse('invalid_argument', 'This bot came from a file or another app: turn it on from its settings, which first lists what wakes it.');
      next.enabled = patch.enabled;
      // Turned on: no longer a bot that has never run since its file.
      if (patch.enabled) delete next.fromFile;
    }
    if (patch.googleRules !== undefined) {
      if (patch.googleRules === null) {
        delete next.googleRules;
      } else {
        const rules = sanitizeGoogleRules(patch.googleRules);
        if (!rules) return refuse('invalid_argument', `googleRules are malformed (at most ${MAX_GOOGLE_RULES}, each naming its account)`);
        if (rules.length > 0) next.googleRules = rules;
        else delete next.googleRules;
      }
    }
    if (patch.askers !== undefined) {
      if (patch.askers === null) {
        delete next.askers;
      } else {
        const askers = sanitizeBotAskers(patch.askers);
        if (!askers) return refuse('invalid_argument', `askers are malformed (mode everyone-trusted, only-me or these; at most ${ASKER_LIMITS.GRANTS_MAX} grants, each host/login for a repository on that host)`);
        if (isDefaultAskers(askers)) delete next.askers;
        else next.askers = askers;
      }
    }
    if (patch.browser !== undefined) {
      if (patch.browser === null) {
        delete next.browser;
      } else {
        const browser = sanitizeBotBrowser(patch.browser);
        if (!browser || browser.source !== 'bot') return refuse('invalid_argument', 'browser must be { enabled, source: "bot" }');
        next.browser = browser;
      }
    }
    if (patch.web !== undefined) {
      if (typeof patch.web !== 'boolean') return refuse('invalid_argument', 'web must be true or false');
      // Hermes would search on all the same: only the mark would go.
      if (!patch.web && botWebApart(next)) return refuse('invalid_argument', 'wmux cannot turn a Hermes bot\'s web search off, and goes on marking what it reads there');
      if (patch.web) next.web = true;
      else delete next.web;
    }
    // A person granted the right to ask wakes it with outside text: only an
    // engine that holds its tools back per call, and never My Hermes on the
    // owner's own Hermes (it takes no wake but the owner's), may hold one.
    const grants = (next.askers?.extra?.length ?? 0) + (next.askers?.people?.length ?? 0);
    if (grants > 0 && (patch.askers !== undefined || patch.engine !== undefined) && askerGrantRefusal(next.engine)) {
      return refuse('invalid_argument', askerGrantRefusal(next.engine) as string);
    }
    // A mail or calendar wake is handled as a guest's: only an engine that
    // holds its tools back per call takes one.
    if (next.googleRules?.length && !botEngineGatesTools(next.engine) && (patch.googleRules !== undefined || patch.engine !== undefined)) {
      return refuse('invalid_argument', 'Gmail and Calendar rules need a bot on an engine that holds its tools back for outside messages (Claude SDK)');
    }
    const guestRule = this.guestRuleRefusal(next, cur);
    if (guestRule) return refuse('invalid_argument', guestRule);
    next.updatedAt = this.now();
    this.bots.set(botId, next);
    // What it could reach until now, for the Activity list.
    const left = normalizeRepoKey(cur.repo?.repoKey);
    const usage = this.usage.get(botId) ?? emptyUsage();
    if (cur.engine.kind !== 'claude-sdk' && next.engine.kind === 'claude-sdk') noteSent(usage, { ownTools: next.updatedAt });
    const came = normalizeRepoKey(next.repo?.repoKey);
    if (left !== came) {
      const { repo: had, repos = [], ...sent } = usage.sent ?? {};
      usage.sent = {
        ...sent,
        repos: [...repos.filter((r) => r.until > next.updatedAt - SENT_KEEP_MS), ...(had ? [{ ...had, until: next.updatedAt }] : [])],
        ...(came ? { repo: { repo: came, from: next.updatedAt } } : {}),
      };
    }
    this.usage.set(botId, usage);
    this.changed();
    return { ok: true, bot: copyProfile(next) };
  }

  /** Set (or, with null, clear) a bot's job. The previous job comes back
   *  with the bot so the caller can offer Undo. */
  setJob(botId: string, job: unknown): (BotStoreResult & { ok: true; previous: string | null }) | Extract<BotStoreResult, { ok: false }> {
    const cur = this.bots.get(botId);
    if (!cur) return refuse('not_found', `no bot ${botId}`);
    const r = this.update(botId, { job });
    return r.ok ? { ...r, previous: cur.job ?? null } : r;
  }

  /** Keep the bot's work folder. Only main calls this, for a folder it just
   *  made (botWorkFolder.ts). */
  setFolder(botId: string, folder: { path: string }): BotStoreResult {
    const cur = this.bots.get(botId);
    if (!cur) return refuse('not_found', `no bot ${botId}`);
    const kept = sanitizeFolder(folder);
    if (!kept) return refuse('invalid_argument', 'a work folder needs an absolute path');
    const next: BotProfile = { ...cur, folder: kept, updatedAt: this.now() };
    this.bots.set(botId, next);
    this.changed();
    return { ok: true, bot: copyProfile(next) };
  }

  /** The folders the owner connected. Only the main window's handlers call
   *  this (pipe/handlers/workFolder.rpc.ts), with paths main resolved. */
  setConnected(botId: string, folders: readonly ConnectedFolder[]): BotStoreResult {
    const cur = this.bots.get(botId);
    if (!cur) return refuse('not_found', `no bot ${botId}`);
    if (folders.length > CONNECTED_FOLDERS_MAX) return refuse('invalid_argument', `a bot has at most ${CONNECTED_FOLDERS_MAX} connected folders`);
    const kept = sanitizeConnected(folders);
    const next: BotProfile = { ...cur, updatedAt: this.now() };
    if (kept.length > 0) next.connected = kept;
    else delete next.connected;
    if (kept.some((f) => f.noSearch)) next.keptFromSearch = true;
    this.bots.set(botId, next);
    this.changed();
    return { ok: true, bot: copyProfile(next) };
  }

  /** Set (or, with null, clear) a bot's picture. Only the main window's
   *  FACTORY_BOT_SET_AVATAR calls this. */
  setAvatar(botId: string, avatar: unknown): BotStoreResult {
    const cur = this.bots.get(botId);
    if (!cur) return refuse('not_found', `no bot ${botId}`);
    const next: BotProfile = { ...cur };
    if (avatar === null) {
      delete next.avatar;
    } else {
      const parsed = parseBotAvatar(avatar);
      if (!parsed) return refuse('invalid_argument', 'avatar must be a square PNG picture');
      next.avatar = parsed;
    }
    next.updatedAt = this.now();
    this.bots.set(botId, next);
    this.changed();
    return { ok: true, bot: copyProfile(next) };
  }

  /** Delete a profile, keeping its tombstone with its colour slot (its
   *  stored one; `hue`, the remover's, only for a profile without one). */
  remove(botId: string, opts: { hue?: number } = {}): boolean {
    const cur = this.bots.get(botId);
    if (!cur || !this.bots.delete(botId)) return false;
    this.usage.delete(botId);
    const tomb = parseRemovedBot({
      id: cur.id, workspaceId: cur.workspaceId, role: cur.role, template: cur.template, name: cur.name,
      avatar: cur.avatar, hue: cur.hue ?? opts.hue, removedAt: this.now(),
    });
    this.removed = this.removed.filter((r) => r.id !== botId);
    if (tomb) this.removed = [...this.removed, tomb].slice(-REMOVED_BOTS_MAX);
    this.changed();
    return true;
  }

  /** Take a removed bot's 1:1 out of the Archive (`clearedAt`); its
   *  tombstone stays, so the cards it wrote keep its name. False when no
   *  tombstone of that id is kept. */
  clearRemoved(botId: string): boolean {
    const tomb = this.removed.find((r) => r.id === botId);
    if (!tomb) return false;
    if (tomb.clearedAt !== undefined) return true;
    const at = this.now();
    this.removed = this.removed.map((r) => (r.id === botId ? { ...r, clearedAt: at } : r));
    this.changed();
    return true;
  }

  /** The removed bots remembered, oldest first (copies). */
  listRemoved(): RemovedBot[] {
    return this.removed.map((r) => ({ ...r }));
  }

  /** Park (or, with null, unpark) a bot. */
  setParked(botId: string, parked: BotProfile['parked'] | null): BotProfile | null {
    const cur = this.bots.get(botId);
    if (!cur) return null;
    const next: BotProfile = { ...cur, updatedAt: this.now() };
    if (parked) next.parked = { reason: parked.reason, at: parked.at, ...(parked.reason === 'error' && parked.until !== undefined ? { until: parked.until } : {}), ...(parked.reason === 'human' && parked.byStop ? { byStop: parked.byStop } : {}) };
    else delete next.parked;
    this.bots.set(botId, next);
    this.changed();
    return copyProfile(next);
  }

  /** The bot's usage (a copy, pruned to the windows). */
  usageOf(botId: string): BotUsage {
    const u = this.usage.get(botId);
    if (!u) return emptyUsage();
    return pruneUsage(sanitizeUsage(JSON.parse(JSON.stringify(u))), this.now());
  }

  /** Mutate a bot's usage and persist. No-op for an unknown bot. */
  mutateUsage(botId: string, fn: (usage: BotUsage) => void): void {
    if (!this.bots.has(botId)) return;
    const u = this.usage.get(botId) ?? emptyUsage();
    fn(u);
    this.usage.set(botId, u);
    void this.persister.schedule().catch((err) => console.warn(`[factory] bots.json write failed: ${String(err)}`));
  }
}

function refuse(code: BotStoreRefusal, message: string): { ok: false; code: BotStoreRefusal; message: string } {
  return { ok: false, code, message };
}

let current: BotStore | null = null;

/** Set by the bot runtime module's start(). */
export function setBotStore(store: BotStore | null): void {
  current = store;
}

export function getBotStore(): BotStore | null {
  return current;
}

/** The folders connected to any bot: no command of a bot, or of a worker
 *  with a signed-in connection, reads them. */
export function everyConnectedFolder(): string[] {
  return [...new Set((getBotStore()?.list() ?? []).flatMap((b) => (b.connected ?? []).map((f) => f.path)))];
}

/** The bot directory for the trigger engine, or null before the factory started. */
export function getBotDirectory(): BotDirectoryApi | null {
  return current;
}
