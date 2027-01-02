// ─── Bots — long-lived agent sessions bound to one workspace ───────────────
//
// A bot is one agent session bound to one workspace: a name, an optional
// picture and an optional job (free text the owner or the bot itself writes,
// part of its system prompt). Every bot holds the same powers
// (shared/botSurface.ts SHARED_SURFACE); a bot made from the Coordinator
// template may also read other workspaces' rooms and facts. Any number of
// bots, of any template, may share a workspace. Bots may run sandboxed
// commands in their own folder (main/factory/botExec.ts), never a terminal
// pane or the repository. Its identity on the pipe is a main-minted token bound to a BotBinding
// (main/deck/commanderTrust.ts `mintBotToken`), carried in the existing
// `commanderToken` envelope field; RpcRouter resolves it onto
// `RpcContext.bot`.
//
// The bundled MCP server runs a bot's tools in bot mode: `--bot=<role>` plus
// `--bot-token-file=<path>` (the token is handed over in a file main writes
// for that one spawn, not in the environment — see
// main/factory/botTokenHandoff.ts and src/mcp/botTokenHandoff.ts).

import type { BotImportedFrom } from './botImportApps';
import type { BotAskers } from './botAskers';
import type { BotBrowserSettings } from './botBrowser';
import type { ConnectedFolder } from './botConnectedFolder';
import type { GoogleRule } from './googleTriggers';
import type { AgentId } from './agentSetup';
import type { FactFilter, FactKind } from './facts';

/** The legacy role tag. Kept in bots.json v1, on the token binding and on
 *  the phone wire as a label; it grants nothing. Powers come from
 *  SHARED_SURFACE (botSurface.ts) and, for the Coordinator, the template. */
export type BotRole = 'lead' | 'triage' | 'verifier' | 'maintainer' | 'moa';
// 'merge' is NOT a bot: it is the lane + executor (model-free).

export const BOT_ROLES: readonly BotRole[] = ['lead', 'triage', 'verifier', 'maintainer', 'moa'];

export function isBotRole(value: unknown): value is BotRole {
  return typeof value === 'string' && (BOT_ROLES as readonly string[]).includes(value);
}

// ── Templates and jobs ──────────────────────────────────────────────────────

/** A starting point for a new bot: it prefills the job text and picks the
 *  default triggers. `coordinator` is the one template that also grants a
 *  power — reading other workspaces' rooms and facts
 *  (botSurface.ts COORDINATOR_READ_EXTENSION). */
export type BotTemplate = 'coordinator' | 'developer' | 'reviewer' | 'issue' | 'researcher' | 'custom';

export const BOT_TEMPLATES: readonly BotTemplate[] = ['coordinator', 'developer', 'reviewer', 'issue', 'researcher', 'custom'];

export function isBotTemplate(value: unknown): value is BotTemplate {
  return typeof value === 'string' && (BOT_TEMPLATES as readonly string[]).includes(value);
}

/** The legacy role a new bot of a template is stored with (bots.json v1 keeps
 *  `role`; the default triggers and budget are still keyed by it). */
export const TEMPLATE_LEGACY_ROLE: Readonly<Record<BotTemplate, BotRole>> = {
  coordinator: 'moa',
  developer: 'lead',
  reviewer: 'verifier',
  issue: 'triage',
  researcher: 'lead',
  custom: 'lead',
};

/** The template a profile stored before templates existed takes from its role. */
export function templateOfRole(role: BotRole): BotTemplate {
  switch (role) {
    case 'moa': return 'coordinator';
    case 'lead': return 'developer';
    case 'verifier': return 'reviewer';
    case 'triage': return 'issue';
    case 'maintainer': return 'custom';
  }
}

/** A profile's template: its own, else the one its legacy role maps to. Every
 *  template check goes through this, never through `role`. */
export function botTemplate(profile: { template?: BotTemplate; role: BotRole }): BotTemplate {
  return profile.template ?? templateOfRole(profile.role);
}

/** The bot may read other workspaces' rooms and facts (the Coordinator). A
 *  missing profile is not one. Pure. */
export function isCoordinatorBot(profile: { template?: BotTemplate; role: BotRole } | null | undefined): boolean {
  return !!profile && botTemplate(profile) === 'coordinator';
}

/** Whether the bot takes a turn on what it is sent now: enabled, and not
 *  parked by the owner or for an error (BotRuntime skips such a bot until it
 *  is resumed; a budget park still runs the owner's messages). Pure. */
export function botTakesTurns(profile: Pick<BotProfile, 'enabled' | 'parked'> | null | undefined): boolean {
  return !!profile && profile.enabled && (!profile.parked || profile.parked.reason === 'budget');
}

/** The bot's new piece of work handed off from its own 1:1 or a group chat
 *  opens a request thread there (main/factory/handoffRouter.ts), which the
 *  conversation shows folded into one work card (shared/botsWork.ts): the
 *  Coordinator, or a bot with the `lead` role (the first bot a name-only
 *  create makes is one). It grants nothing; powers stay with
 *  isCoordinatorBot. Pure. */
export function delegatesFromConversation(profile: { template?: BotTemplate; role: BotRole } | null | undefined): boolean {
  return isCoordinatorBot(profile) || profile?.role === 'lead';
}

/** Longest job text, in UTF-16 units after trimming. */
export const BOT_JOB_MAX = 2000;

/** A job the bot store accepts: trimmed, 1..BOT_JOB_MAX long, no control
 *  characters other than newline and tab. Undefined otherwise. An empty job
 *  is expressed by leaving the field out, never by ''. */
export function normalizeBotJob(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const job = raw.replace(/\r\n?/g, '\n').trim();
  if (job.length === 0 || job.length > BOT_JOB_MAX) return undefined;
  return /[\p{Cc}\u2028\u2029]/u.test(job.replace(/[\n\t]/g, ' ')) ? undefined : job;
}

/** The agent behind a bot. v1 default is `claude-sdk`; `claude-pty` stays as a
 *  billing hedge; `acp` runs any ACP command and is opt-in. An `acp` engine
 *  with `preset: 'hermes'` runs Hermes Agent with the settings wmux writes and
 *  verifies (main/factory/hermesEngine.ts); its `command`/`args` are stored
 *  only so a build without presets keeps the bot (it refuses ACP), and main
 *  ignores them. `mode` is how wmux attaches to Hermes: `managed` (wmux's own
 *  Hermes home and settings) or `own` ("My Hermes": the owner's own Hermes
 *  profile, `profile`, never written by wmux). A missing or unknown mode
 *  reads as managed, so a build that does not know `own` runs such a bot on
 *  wmux's managed Hermes, never on the owner's. This version stores `own`
 *  but does not run it (main/factory/botEngines.ts refuses it). */
export type BotEngine =
  | { kind: 'claude-sdk'; model?: string; effort?: string }
  | { kind: 'claude-pty'; model?: string }
  | { kind: 'acp'; command: string; args: string[]; preset?: 'hermes'; mode?: HermesAttachMode; profile?: string };

/** How a Hermes bot attaches to Hermes (BotEngine `mode`). */
export type HermesAttachMode = 'managed' | 'own';

/** The Hermes profile that is `~/.hermes` itself (Hermes's own name for it). */
export const MY_HERMES_DEFAULT_PROFILE = 'default';

/** A Hermes profile name: `default`, or a named profile's id as Hermes
 *  checks it (hermes_cli/profiles.py `_PROFILE_ID_RE`). It becomes a path
 *  component, so nothing else is accepted. */
export const HERMES_PROFILE_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** Whether `raw` is a Hermes profile name wmux accepts. Pure. */
export function isHermesProfileName(raw: unknown): raw is string {
  return typeof raw === 'string' && HERMES_PROFILE_RE.test(raw);
}

/** The engine of a bot on the owner's own Hermes profile. Pure. */
export function myHermesEngine(profile: string = MY_HERMES_DEFAULT_PROFILE): BotEngine {
  return { kind: 'acp', command: 'hermes', args: ['acp'], preset: 'hermes', mode: 'own', profile };
}

/** Whether `engine` is the owner's own Hermes ("My Hermes"). Pure. */
export function isOwnHermesEngine(engine: BotEngine | undefined): boolean {
  return engine?.kind === 'acp' && engine.preset === 'hermes' && engine.mode === 'own';
}

/** The Hermes profile an own-mode engine is bound to, else null. Pure. */
export function ownHermesProfile(engine: BotEngine | undefined): string | null {
  if (!isOwnHermesEngine(engine) || engine?.kind !== 'acp') return null;
  return engine.profile ?? MY_HERMES_DEFAULT_PROFILE;
}

export const DEFAULT_BOT_ENGINE: BotEngine = { kind: 'claude-sdk' };

/** The engine a bot on Hermes stores. */
export const HERMES_BOT_ENGINE: BotEngine = Object.freeze({ kind: 'acp', command: 'hermes', args: ['acp'], preset: 'hermes', mode: 'managed' }) as BotEngine;

/** Whether `engine` is the Hermes preset. Pure. */
export function isHermesEngine(engine: BotEngine | undefined): boolean {
  return engine?.kind === 'acp' && engine.preset === 'hermes';
}

/** A bot on wmux's Hermes whose web use marks its conversation (BotProfile.web
 *  set: every new one, and one whose owner asked for it). Its engine goes to
 *  the web without asking wmux, so a signed-in task's data stays out of it
 *  (main/factory/webApart.ts). Pure. */
export function botWebApart(bot: { engine: BotEngine; web?: boolean } | null | undefined): boolean {
  return !!bot && bot.web === true && isHermesEngine(bot.engine) && !isOwnHermesEngine(bot.engine);
}

/** The agent CLI the default engine runs (claude-sdk spawns Claude Code): a
 *  new bot's turns need this agent ready. */
export const DEFAULT_BOT_ENGINE_AGENT: AgentId = 'claude';

/** Whether a bot's engine refuses its built-in tools per call in a wake not
 *  known clean of a guest's words (ClaudeSdkAdapter's guest gate). A bot on
 *  any other engine takes no such wake. This is the one wake-source gate for
 *  an engine: every guest-wake check reads it (a Hermes bot, managed mode
 *  included, takes no guest wake). Pure. */
export function botEngineGatesTools(engine: BotEngine | undefined): boolean {
  return (engine?.kind ?? DEFAULT_BOT_ENGINE.kind) === 'claude-sdk';
}

/** Whether wmux sees the bot go to the web: its engine asks wmux before each
 *  tool, or is a Hermes whose web use marks its conversation. Pure. */
export function botWebSeen(bot: { engine: BotEngine; web?: boolean }): boolean {
  return botEngineGatesTools(bot.engine) || botWebApart(bot);
}

/** Why a bot on such an engine is not woken from a guest's message, or from
 *  anything that follows from one. */
export const BOT_TAKES_NO_GUEST_WAKES = 'this bot can\'t take guest messages: its engine cannot hold its tools back for them';

/** The models a NEW bot of a template starts on (main/factory/botStore.ts
 *  `create`, when the caller names no engine or worker agent): `brain` is
 *  the bot's own `claude-sdk` model (BotEngine.model), `worker` its fan-out
 *  workers' (BotProfile.workerAgent). The ids are aliases from the model
 *  catalog (shared/claudeModels.ts CLAUDE_MODEL_OPTIONS), so they follow the
 *  installed claude CLI's newest model of that tier. A stored bot is never
 *  moved onto these; a template absent here starts on the defaults. */
export const TEMPLATE_MODEL_DEFAULTS: Readonly<Partial<Record<BotTemplate, { brain?: { model: string }; worker?: BotWorkerAgent }>>> = {
  coordinator: { brain: { model: 'haiku' } },
  issue: { brain: { model: 'haiku' } },
  researcher: { brain: { model: 'haiku' } },
  developer: { worker: { agent: 'claude', model: 'opus' } },
  reviewer: { worker: { agent: 'claude', model: 'opus' } },
};

/** The agent CLI a bot's fan-out workers run on (shared/botWorkerAgent.ts):
 *  a slug from fan-out's closed agent table that has a bot-worker guard, plus
 *  an optional model and effort. Set only by the owner; absent = the bot
 *  presets' own engine (Claude Code). */
export interface BotWorkerAgent {
  agent: string;
  model?: string;
  effort?: string;
}

export interface BotBudget {
  /** Turns per rolling hour. Absent = no hourly cap (never 0: a stored 0 is
   *  read as absent and refused on write). */
  maxTurnsPerHour?: number;
  maxTurnsPerDay: number;
  maxConcurrentWorkers: number;
  maxWorkerHoursPerDay: number;
  turnTimeoutMs: number;
}

/** Default budget per legacy role (a new bot's role follows its template,
 *  TEMPLATE_LEGACY_ROLE). No hourly cap: a group conversation takes many
 *  turns in an hour; the day cap (generous: a busy group room runs a bot
 *  some sixty turns in three hours) bounds the spend. Every bot may start
 *  workers (the Coordinator included). */
export const DEFAULT_BOT_BUDGETS: Readonly<Record<BotRole, BotBudget>> = {
  lead:       { maxTurnsPerDay: 200, maxConcurrentWorkers: 3, maxWorkerHoursPerDay: 6, turnTimeoutMs: 600_000 },
  triage:     { maxTurnsPerDay: 200, maxConcurrentWorkers: 1, maxWorkerHoursPerDay: 4, turnTimeoutMs: 600_000 },
  verifier:   { maxTurnsPerDay: 200, maxConcurrentWorkers: 1, maxWorkerHoursPerDay: 6, turnTimeoutMs: 600_000 },
  maintainer: { maxTurnsPerDay: 4,   maxConcurrentWorkers: 1, maxWorkerHoursPerDay: 1, turnTimeoutMs: 600_000 },
  moa:        { maxTurnsPerDay: 200, maxConcurrentWorkers: 1, maxWorkerHoursPerDay: 4, turnTimeoutMs: 600_000 },
};

export interface BotTrigger {
  kind: FactKind;
  filter?: FactFilter;
  /** Coalesce up to `max` matching facts within `windowMs` into one wake. */
  batch?: { windowMs: number; max: number };
}

export interface BotProfile {
  version: 1;
  /** 'bot-' + 8 hex, stable across restarts. */
  id: string;
  workspaceId: string;
  /** Legacy tag (see BotRole); identity, never updated. */
  role: BotRole;
  /** The template the bot was made from. Absent only on a profile written
   *  before templates; the store fills it from `role` on read (botTemplate). */
  template?: BotTemplate;
  /** The recipe "Add bot" started it from (shared/botRecipes.ts). Display
   *  only: its profile lists what the recipe's connections still need. It
   *  grants nothing and is never updated. An id this build does not know is
   *  kept and not shown. */
  recipe?: string;
  /** Display name, e.g. "Wmux Dev". */
  name: string;
  /** What the bot does, in the owner's words (normalizeBotJob). Part of its
   *  system prompt. Written by the owner (profile, bot.update) or by the bot
   *  itself (job_set → bot.setJob, during a wake on the owner's words). */
  job?: string;
  engine: BotEngine;
  /** What its fan-out workers run on (absent: the presets' own engine). */
  workerAgent?: BotWorkerAgent;
  triggers: BotTrigger[];
  budget: BotBudget;
  /** The repo the bot acts on (fan-out needs it: a bot has no pane cwd).
   *  `originPin`: origin's address as the repository config held it when
   *  the folder was picked (shared/originPin.ts); a task with no pin of its
   *  own is held to it. */
  repo?: { repoKey: string; repoPath: string; originPin?: string };
  /** The bot's work folder, where the files it writes for the owner are: made
   *  and set by main alone (factory/botWorkFolder.ts). It is this computer's
   *  and never goes into an exported bot. Absent: none was needed yet. */
  folder?: { path: string };
  /** Folders of the owner's the bot reads (shared/botConnectedFolder.ts), at
   *  most CONNECTED_FOLDERS_MAX: set by the owner's own window alone, and like
   *  `folder` this computer's, never in an exported bot. */
  connected?: ConnectedFolder[];
  /** The owner has kept one of its folders out of web searches, now or
   *  earlier (ConnectedFolder.noSearch); set by main, never taken back. */
  keptFromSearch?: true;
  /** The owner's picture for the bot: a `data:image/png;base64,` URL of a
   *  square PNG at most BOT_AVATAR_PX wide, written only by main. Absent =
   *  the UI draws the name's initials. */
  avatar?: string;
  /** Its identity colour slot, 0..BOT_IDENTITY_SLOTS-1 (its character):
   *  given by main at create, the first slot free among its workspace's
   *  bots in IDENTITY_SPREAD order, and kept for its life, so a relaunch or
   *  another bot's removal never moves it. Absent only on a profile written
   *  before slots were stored (the store fills it on load). */
  hue?: number;
  enabled: boolean;
  /** Made by the first run (main/firstRun/firstBot.ts). At most one live bot
   *  carries it: a later first run finds this one instead of making another.
   *  Written once, at create. */
  firstRun?: true;
  /** Added from a file (shared/botPackage.ts) and not turned on since: the
   *  first turn-on asks first, listing what wakes it. Set at create,
   *  dropped by the store when it is turned on. */
  fromFile?: true;
  /** Brought over from another app's bot on this computer
   *  (shared/botImportApps.ts): its app and a hash of its folder, never the
   *  path. Kept when it is turned on; never exported. */
  importedFrom?: BotImportedFrom;
  /** `until`: an error park at the provider's usage limit, lifted by
   *  itself then (an older build reads it as a plain error park).
   *  `byStop`: a `human` park the owner's Stop made ('bot': Stop for this
   *  bot, 'all': Stop all) — it rests until the owner resumes it, and that
   *  Resume also brings back the routines the stop paused (an older build
   *  reads it as a plain pause). */
  parked?: { reason: 'budget' | 'error' | 'human'; at: number; until?: number; byStop?: 'bot' | 'all' };
  /** The Gmail and Calendar rules it listens with (googleTriggers.ts): only
   *  these wake it on `mail.received` / `calendar.starting_soon`. Its own
   *  field, not a trigger kind, so a build without it keeps the bot and drops
   *  the rules. Set by the owner only (bot.update); hidden from other bots. */
  googleRules?: GoogleRule[];
  /** Whose GitHub or GitLab activity may wake it (botAskers.ts); absent:
   *  the factory's trusted authors and the owner, as before. Its own field,
   *  so a build without it keeps the bot. Set by the owner only (bot.update);
   *  hidden from bots. */
  askers?: BotAskers;
  /** Whether its workers may use the browser, and which one (botBrowser.ts);
   *  absent: off. Its own field, so a build without it keeps the bot. Set by
   *  the owner only (bot.update). */
  browser?: BotBrowserSettings;
  /** It may search the web in its own turns (main/factory/botWeb.ts; a
   *  Claude bot's). Absent: no. Its own field, so a build without it keeps
   *  the bot. Set by the owner only (bot.update); hidden from bots. */
  web?: true;
  createdAt: number;
  updatedAt: number;
}

export const BOT_ID_RE = /^bot-[0-9a-f]{8}$/;

/** How many identity colour slots a bot's face takes from (the renderer's
 *  BOT_IDENTITY_HUES). */
export const BOT_IDENTITY_SLOTS = 8;

/** The order a room's bots take the identity colours in: each next colour
 *  far from those before it (teal, violet, magenta, blue, slate, …), never
 *  the palette's neighbour, so a room's first five bots read apart. */
export const IDENTITY_SPREAD = [5, 2, 4, 0, 7, 3, 6, 1] as const;

export type IdentityBot = Pick<BotProfile, 'id' | 'createdAt' | 'workspaceId'>;

/** Each bot's colour slot among `bots`, per room (workspace): oldest first
 *  (then by id), a bot takes the first slot of IDENTITY_SPREAD that the
 *  fewest bots of its room hold (`taken`: slots its room's bots already
 *  hold) — two bots of a room never share one while the palette lasts. Pure. */
export function identityHueIndexes(bots: readonly IdentityBot[], taken: readonly { workspaceId: string; index: number }[] = []): Map<string, number> {
  const n = BOT_IDENTITY_SLOTS;
  const order = [...bots].sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const used = new Map<string, number[]>();
  const usedIn = (ws: string) => {
    let u = used.get(ws);
    if (!u) { u = new Array<number>(n).fill(0); used.set(ws, u); }
    return u;
  };
  for (const t of taken) usedIn(t.workspaceId)[t.index] += 1;
  const out = new Map<string, number>();
  for (const b of order) {
    if (out.has(b.id)) continue;
    const u = usedIn(b.workspaceId);
    const least = Math.min(...u);
    const pick = IDENTITY_SPREAD.find((i) => u[i] === least) ?? IDENTITY_SPREAD[0];
    u[pick] += 1;
    out.set(b.id, pick);
  }
  return out;
}

/** Whether a value is an identity colour slot. */
export function isIdentitySlot(v: unknown): v is number {
  return Number.isInteger(v) && (v as number) >= 0 && (v as number) < BOT_IDENTITY_SLOTS;
}

/** What is kept of a removed bot (bots.json `removed`): enough for the cards
 *  it wrote to keep its name and face, marked as removed. */
export interface RemovedBot {
  id: string;
  workspaceId: string;
  role: BotRole;
  template?: BotTemplate;
  name: string;
  /** Its picture, when it had one (BotProfile.avatar). */
  avatar?: string;
  /** Its identity colour slot, 0..BOT_IDENTITY_SLOTS-1, when the remover
   *  knew it (the Bots page does). */
  hue?: number;
  removedAt: number;
  /** The owner removed its 1:1 from the Bots page's Archive: the chat is no
   *  longer listed, and the tombstone stays so its cards keep its name. */
  clearedAt?: number;
}

/** Edge of the stored avatar PNG, in pixels. */
export const BOT_AVATAR_PX = 128;

/** Longest bot name, in UTF-16 units after trimming. */
export const BOT_NAME_MAX = 64;

/** Bots the store holds at most. */
export const BOTS_MAX = 64;

/** A stored bot name read back: trimmed, 1..BOT_NAME_MAX long, no control
 *  or line-separator characters. Looser than normalizeBotName, so a name
 *  stored before its path-separator rule still loads. Undefined otherwise. */
export function storedBotName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const name = raw.trim();
  if (name.length === 0 || name.length > BOT_NAME_MAX) return undefined;
  return /[\p{Cc}\u2028\u2029]/u.test(name) ? undefined : name;
}

/** A name the bot store accepts on create / update: a storedBotName with no
 *  path separator (`/`, `\`), so a pasted command or path is not taken for
 *  a name. Letters of any script, spaces and other punctuation are fine.
 *  Undefined otherwise. */
export function normalizeBotName(raw: unknown): string | undefined {
  const name = storedBotName(raw);
  return name && !/[/\\]/.test(name) ? name : undefined;
}

/** What a bot token resolves to. */
export interface BotBinding { workspaceId: string; botId: string; role: BotRole; }

/** A bot token's narrowed surface. `room-post`: a bot on My Hermes (the
 *  owner's own Hermes) holds one wmux tool, `room_post`; RpcRouter refuses
 *  every other method for its token. `no-web`: a Hermes bot wmux runs, which
 *  has web tools of its own: all but `web_read`. Absent: the shared surface. */
export type BotSurfaceNarrowing = 'room-post' | 'no-web';

const BINDING_WORKSPACE_RE = /^[A-Za-z0-9._-]{1,80}$/;

/** A well-formed binding (non-empty workspace, bot id shape, known role). */
export function isBotBinding(value: unknown): value is BotBinding {
  if (!value || typeof value !== 'object') return false;
  const b = value as Record<string, unknown>;
  return typeof b.workspaceId === 'string'
    && BINDING_WORKSPACE_RE.test(b.workspaceId)
    && typeof b.botId === 'string'
    && BOT_ID_RE.test(b.botId)
    && isBotRole(b.role);
}

export type BotPresence = 'running' | 'idle' | 'parked' | 'stopped' | 'unknown';
// 'unknown' = the profile exists but the runtime has not restored or pinged
// the session yet. unknown ≠ offline: the queue keeps accepting wakes.

export interface BotStatus {
  botId: string;
  presence: BotPresence;
  sessionId?: string;
  /** `threadId`: the room thread the running turn answers in (absent: none,
   *  or `general`), so a busy line shows in that conversation only. */
  currentTurn?: { /** Not told to other bots, nor the thread. */ wakeId?: string; startedAt: number; threadId?: string };
  queueDepth: number;
  /** The owner's messages waiting for the running turn to end, in the order
   *  they run: each one's thread, and how many wakes run before it. Absent:
   *  none, or stopping the turn would not start them (the bot is paused, or
   *  on My Hermes, where a stopped turn may still run). Not told to bots. */
  ownerMessages?: { threadId?: string; ahead: number; /** The running turn can take it now (bot.addNow). */ addable?: true }[];
  /** The owner's messages added to a turn (bot.addNow), by room card:
   *  written into it, taken in, or come too late and waiting to run. Not
   *  told to bots. */
  addedMessages?: { cardId: string; state: 'adding' | 'added' | 'next' }[];
  /** turnsHour is null when the bot has no hourly cap. `workerSlots`: the
   *  workers the bot may start now under its own cap, `factoryWorkerSlots`:
   *  under the factory-wide one (every bot's workers counted). A full slot is
   *  not a budget limit: one frees when a worker ends. Absent: not known. */
  budgetLeft: { turnsHour: number | null; turnsDay: number; workerHoursDay: number; workerSlots?: number; factoryWorkerSlots?: number };
  /** What the profile's Today block shows beside budgetLeft (absent from an
   *  older build). */
  usage?: BotStatusUsage;
  /** The subscription usage limits of the Claude account the bot's brain
   *  runs on, from the usage readings wmux already holds (absent: another
   *  engine, nothing read yet, or the caller is a bot). */
  quota?: BotQuota;
  lastError?: {
    message: string;
    at: number;
    /** A stable cause when the park came from engine_unavailable (engineError.ts). */
    code?: 'not_installed' | 'not_logged_in' | 'mcp_missing' | 'acp_test_only' | 'unusable' | 'api_key_missing' | 'subscription_refused' | 'hermes_not_ready' | 'hermes_mcp_missing' | 'hermes_tools_changed' | 'my_hermes_unavailable' | 'other';
    /** `not_logged_in` on a registered account (not the default sign-in):
     *  that account's name. */
    account?: string;
  };
}

/** One usage-limit window of a bot's account. */
export interface BotQuotaWindow {
  /** Percent used, 0-100. */
  pct: number;
  /** When the window resets (Unix ms); absent when not reported. */
  resetsAt?: number;
}

/** A bot's account and its usage limits (main/factory/botQuota.ts). */
export interface BotQuota {
  /** The registered account's name; null: the default Claude login. */
  accountName: string | null;
  /** The 5-hour window; absent when it was not read or has reset since. */
  session?: BotQuotaWindow;
  /** The weekly window; absent when it was not read or has reset since. */
  weekly?: BotQuotaWindow;
}

/** A bot's use of its limits now (main/factory/budget.ts). */
export interface BotStatusUsage {
  /** Turns started in the last hour; null when the bot has no hourly cap. */
  turnsHour: number | null;
  turnsDay: number;
  /** Worker time in the last day, in hours (may pass the cap: a running
   *  worker counts up to now). */
  workerHoursDay: number;
  /** When out of turns: when a turn is allowed again (absent: never, a cap
   *  of 0). */
  nextTurnAt?: number;
  /** When out of worker time and no worker of its runs: when its worker
   *  time drops below the cap. */
  workerTimeAt?: number;
  /** Its workers running now, as the fan-out's cap counts them. */
  workersRunning?: number;
  /** Its new workers waiting for an agent slot (they count against its cap). */
  workersWaiting?: number;
  /** Bot workers running factory-wide (cap WAKE_LIMITS.GLOBAL_CONCURRENT_WORKERS). */
  factoryWorkers?: number;
  /** The factory's agent slots (Settings › Bots). */
  slots?: { inUse: number; cap: number };
  /** The engine's cost estimate for the bot's turns in the last day and in
   *  all, in USD at API prices (absent: none reported). A subscription is
   *  not charged this; it only sizes the use. */
  costUsdDay?: number;
  costUsdTotal?: number;
}

export const BOT_RPC = {
  list: 'bot.list', create: 'bot.create', update: 'bot.update', remove: 'bot.remove',
  status: 'bot.status', wake: 'bot.wake', park: 'bot.park', resume: 'bot.resume', interrupt: 'bot.interrupt', addNow: 'bot.addNow',
  /** `job_set`: the bot's own job (BotSetJobParams). Also the operator's. */
  setJob: 'bot.setJob',
  /** `stop_my_work`: stop the calling bot's own workers and pause its
   *  routines (factoryStop.ts primitives for that bot); the stop lands after
   *  the current turn. A bot only ever stops itself. */
  stopMyWork: 'bot.stopMyWork',
  /** `worker_resume`: relaunch the stopped worker of an ended task the
   *  calling bot started, with the same conversation in the same folder
   *  (main/factory/workerReclaim.ts), optionally with a message for it. */
  resumeWorker: 'bot.resumeWorker',
  /** `worker_message`: deliver text to the live worker of an open task the
   *  calling bot started (BotWorkerMessageParams), through the gated pane
   *  delivery the report nudge uses (it waits while someone types there).
   *  Refused when the worker's agent is not running; rate-limited per task. */
  workerMessage: 'bot.workerMessage',
  /** `web_read`: one public web page as text, fetched by main
   *  (main/factory/botWebReadModule.ts). A Claude bot with `web` on only. */
  webRead: 'bot.webRead',
  /** `question_close`: close one of the calling bot's own open question
   *  cards (BotQuestionCloseParams) once it no longer needs an answer. */
  questionClose: 'bot.questionClose',
} as const;

/** `bot.workerMessage` params. */
export interface BotWorkerMessageParams {
  /** An open task (`wtask-…`) the calling bot started. */
  taskId: string;
  /** What the worker should read, 1..BOT_WORKER_MESSAGE_LIMITS.TEXT_MAX. */
  text: string;
}

/** `bot.workerMessage` result: `delivered` once the text reached the
 *  worker's prompt; `held` when the gated delivery gave up (someone kept
 *  typing, the pane stayed busy) and nothing was typed. */
export type BotWorkerMessageResult =
  /** `note`: what the message's `add files:` line did (main/factory/taskFiles.ts). */
  | { ok: true; status: 'delivered'; taskId: string; note?: string }
  | { ok: false; code: 'held' | 'not_found' | 'not_running' | 'rate_limited' | 'invalid_argument' | 'factory_off' | 'not_now' | 'not_started' | 'not_authorized'; message: string };

export const BOT_WORKER_MESSAGE_LIMITS = {
  TEXT_MAX: 4000,
  /** Shortest gap between two messages to one task's worker. */
  MIN_GAP_MS: 30_000,
  /** Messages one task's worker may get in a rolling hour. */
  PER_HOUR: 10,
} as const;

/** `bot.questionClose` params: one of the caller's own open `question`
 *  cards, in its own workspace's room. */
export interface BotQuestionCloseParams {
  cardId: string;
}

/** `bot.setJob` — set or clear a job. A bot may set only its own (botId
 *  omitted or its own), and only while it runs a wake whose reason is the
 *  owner's words (`human`); main posts a `job_changed` card (room.ts
 *  RoomCard.jobChange) the owner can undo. The operator may set any bot's. */
export interface BotSetJobParams {
  botId?: string;
  /** The new job (normalizeBotJob), or null to clear it. */
  job: string | null;
}

/** main → renderer push on BOT_EVENT. The renderer re-reads what changed;
 *  the payload carries no secret value and no picture.
 *  - `bot.status`: one bot's runtime status;
 *  - `bots-changed`: profiles (or their tasks) changed;
 *  - `approvals-changed`: the pending approval requests or the
 *    remembered rules changed (shared/botApproval.ts);
 *  - `routines-changed`: a bot's routines changed (shared/botRoutine.ts);
 *  - `secrets-changed`: the stored secret names or their use changed
 *    (shared/botSecret.ts);
 *  - `connectors-changed`: the connection library changed
 *    (shared/botConnector.ts);
 *  - `groups-changed`: the owner's group chats changed (shared/botGroup.ts);
 *  - `folders-changed`: the owner's bot folders changed (shared/botFolder.ts);
 *  - `skills-changed`: a bot's skills changed (shared/botSkill.ts);
 *  - `memory-changed`: a bot's notes, the owner's profile or their people changed
 *    (shared/botMemory.ts);
 *  - `commands-changed`: a bot's command decisions, rules or switch
 *    changed (shared/botCommand.ts);
 *  - `hands-changed`: a pane was handed to a bot, or a hand-off changed or
 *    ended (shared/botHand.ts);
 *  - `settings-changed`: the factory settings changed (the bots switched
 *    on or off, from any caller). */
export type BotEventPayload =
  | { type: 'bot.status'; status: BotStatus }
  /** `botId`: only this one's work changed. */
  | { type: 'bots-changed'; botId?: string }
  | { type: 'approvals-changed'; workspaceId?: string }
  | { type: 'routines-changed'; botId?: string }
  | { type: 'secrets-changed' }
  | { type: 'connectors-changed' }
  | { type: 'groups-changed' }
  | { type: 'folders-changed' }
  | { type: 'skills-changed'; botId?: string }
  | { type: 'memory-changed'; botId?: string }
  | { type: 'commands-changed'; botId?: string }
  | { type: 'hands-changed'; botId?: string }
  | { type: 'settings-changed' };

export const BOT_EVENT = 'bot.event';

// ── MCP bot mode (argv) ─────────────────────────────────────────────────────

/** `--bot=<role>`: the bundled MCP server runs in bot mode — it registers the
 *  shared bot surface and claims the bot role on every RPC. An argv flag,
 *  never an env var. */
export const BOT_MODE_ARG_PREFIX = '--bot=';
/** `--bot-token-file=<path>`: where the bot token is read from (once). */
export const BOT_TOKEN_FILE_ARG_PREFIX = '--bot-token-file=';
/** `--bot-surface=room-post`: the server registers only `room_post` (the
 *  token's own narrowing, which main enforces, is the boundary). */
export const BOT_SURFACE_ARG_PREFIX = '--bot-surface=';
/** `--bot-token-file-keep`: read the token file without deleting it. For an
 *  agent host that starts the same MCP command more than once per session
 *  (Hermes: one discovery child, then the one its turns use); the spawner
 *  removes the file and revokes the token when the session ends. */
export const BOT_TOKEN_FILE_KEEP_ARG = '--bot-token-file-keep';

function lastArg(argv: readonly string[], prefix: string): string | undefined {
  const hit = [...argv].reverse().find((a) => a.startsWith(prefix));
  return hit === undefined ? undefined : hit.slice(prefix.length);
}

/** The raw `--bot=` value (last one wins), or undefined. Unvalidated, so the
 *  server can report an unknown role itself. */
export function botArgValue(argv: readonly string[]): string | undefined {
  return lastArg(argv, BOT_MODE_ARG_PREFIX);
}

/** The `--bot-surface=` narrowing (last one wins), or undefined. An unknown
 *  value narrows to nothing (the caller fails closed). */
export function botSurfaceArgValue(argv: readonly string[]): string | undefined {
  return lastArg(argv, BOT_SURFACE_ARG_PREFIX);
}

/** The `--bot-token-file=` path (last one wins), or undefined. */
export function botTokenFileArgValue(argv: readonly string[]): string | undefined {
  return lastArg(argv, BOT_TOKEN_FILE_ARG_PREFIX);
}

/** The MCP server args (after the bundle path) for one bot spawn. The role
 *  is the legacy tag; every bot server lists the same shared surface. */
export function botMcpArgs(role: BotRole, tokenFile: string, keep = false, surface?: BotSurfaceNarrowing): string[] {
  return [
    `${BOT_MODE_ARG_PREFIX}${role}`,
    `${BOT_TOKEN_FILE_ARG_PREFIX}${tokenFile}`,
    ...(keep ? [BOT_TOKEN_FILE_KEEP_ARG] : []),
    ...(surface ? [`${BOT_SURFACE_ARG_PREFIX}${surface}`] : []),
  ];
}
