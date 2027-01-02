// ─── Command Deck — Claude Agent SDK brain adapter (Phase 2, P2b) ────────────
//
// The one concrete BrainAdapter Phase 2 ships. Drives the fleet through the
// `@anthropic-ai/claude-agent-sdk` `query()` — running in the MAIN process
// (subprocess spawn + file access), NOT the renderer.
//
// Phase 0 proved the three load-bearing facts this adapter relies on:
//   1. `query()` runs on SUBSCRIPTION auth when ANTHROPIC_API_KEY is absent
//      (apiKeySource=none) — zero-API, the wmux moat. We force this by scrubbing
//      the key from the spawned env.
//   2. `options.mcpServers = { wmux: { type:'stdio', command:'node', args:[<mcp
//      bundle>] } }` + `allowedTools:['mcp__wmux__…']` gives the brain the live
//      fleet as hands.
//   3. `options.resume: sessionId` threads turns across subprocesses — the
//      process-crossing continuity Phase 3's reboot survival will build on.
//
// Turn model: each `send()` is ONE `query()` call. The first turn launches
// fresh (system prompt + one-shot fleet context prepended to the prompt);
// every later turn passes `resume: this._sessionId`, so the transcript is
// recalled from disk rather than re-sent. The session manager guarantees one
// turn at a time, so a single `_active` handle is enough for `interrupt()`.

import * as fs from 'fs';
import type { ClaudeEffort } from '../../shared/claudeModels';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { app } from 'electron';
import { getWmuxDir } from '../../daemon/config';
import { loadCommanderMemory, getMemoryRootDir } from './commanderMemory';
import { loadBotMemory } from '../factory/botMemory';
import { getAccountStore } from '../account/accountStore';
import { trackedQueryFn } from '../usage/idleRise';
import { resolveBackgroundLaunch, type BackgroundLaunch } from '../account/backgroundLaunchAccount';
import { mintBotToken, mintCommanderToken, revokeCommanderToken } from './commanderTrust';
import { writeBotTokenHandoff, type BotTokenHandoff } from '../factory/botTokenHandoff';
import type { ConnectedFolder } from '../../shared/botConnectedFolder';
import { checkConnectedSearch, connectedDenyRules, connectedPrompt, decideConnectedRead, deepest, noteCoveredFolders, within, type ConnectedContext, type ConnectedDecision } from '../factory/connectedFolders';
import { BOT_REPO_READ_TOOLS, botRepoReadDenyRules, evaluateBotRepoRead, grepOutputNamesProtected } from '../factory/botRepoRead';
import { BOT_REPO_GIT_PROMPT, BOT_REPO_GIT_SERVER, isBotRepoGitTool } from '../factory/botRepoGit';
import { createBotRepoGitServer } from '../factory/botRepoGitServer';
import { redactStoredSecretsDeep } from '../factory/secretRedaction';
import { appsPrompt } from '../factory/appAsks';
import { BOT_WEB_PROMPT, BOT_WEB_SEARCH_TOOL, BotWebGate, noteSearchResults } from '../factory/botWeb';
import { filesTurn, guestGateProvenance, lookGate, pageTurn, runningWakeAttended } from '../factory/wakeTaint';
import { BOT_FILE_TOOLS, botFilesPrompt, decideBotFileTool, isInFolder, sayRoutineRefusal, settleBotCommand, touchesWorkFolders, workPath, type BotFilesContext, type BotFilesDecision } from '../factory/botFiles';
import { getBotFileRecords, type WriteEnd } from '../factory/botFileRecords';
import { sweepOwnersVersions } from '../factory/botFileCopies';
import { botWorkRoots, type WorkFolder } from '../factory/botWorkFolder';
import { commandInFolder } from '../factory/botCommandFloor';
import { BOT_EXEC_TOOLS, BOT_SWITCHED_OFF, botExecSwitchedOff, evaluateBotExecTool, logBotExecDecision, reviewUnlistedCommand, type BotExecDecision } from '../factory/botExec';
import { BOT_COMMAND_REVIEWER_LIMITS, BotCommandReviewer, sdkReviewerAsk } from '../factory/botCommandReviewer';
import { UNSETTABLE_ENV_NAME, botSandboxSettings, type BotExecSupport } from '../factory/botExecSandbox';
import { botCommandRulesFor, botCommandsEnabled } from '../factory/botCommandRules';
import { claudeNotFoundMessage } from '../factory/engineError';
import type { BotClaudeAuth } from '../factory/claudeApiKey';
import type { BotBinding } from '../../shared/bot';
import { FILES_TURN_SURFACE_REFUSAL, GUEST_SAFE_BUILTIN_TOOLS, GUEST_TURN_SURFACE_REFUSAL, LOOK_SAFE_BUILTIN_TOOLS, LOOK_TURN_SURFACE_REFUSAL, PAGE_TURN_SURFACE_REFUSAL, SHARED_SURFACE } from '../../shared/botSurface';
import { evaluateCommanderToolPermission } from './commanderToolSandbox';
import { BotToolGuard, botToolNamingRule } from './botToolGuard';
import { COMMANDER_MODE_ARG, COMMANDER_TOOL_SURFACE, COMMANDER_ONLY_TOOLS } from '../../shared/commanderSurface';
import {
  type BrainAdapter,
  type BrainEvent,
  type BrainImage,
  type BrainSendOptions,
  type BrainStartOptions,
  type RawSdkMessage,
  createNormalizeState,
  normalizeSdkMessage,
} from './BrainAdapter';
import { OpenInput } from './openInput';

/** What a bot on a Claude API key never inherits: every variable under
 *  these prefixes (any provider, endpoint, credential, header or host-managed
 *  setting claude reads), plus the one Bedrock credential outside them, so
 *  the key reaches Anthropic's API only. Matched ignoring case (Windows env
 *  names are). wmux's own values (`launch.env`) are applied after. */
export const BOT_API_KEY_CLEARED_PREFIXES: readonly string[] = ['ANTHROPIC_', 'CLAUDE_CODE_', '_CLAUDE_CODE_'];
export const BOT_API_KEY_CLEARED_NAMES: readonly string[] = ['AWS_BEARER_TOKEN_BEDROCK'];

/** Whether an inherited variable is dropped for a bot on an API key. Pure. */
export function clearedForBotApiKey(name: string): boolean {
  const upper = name.toUpperCase();
  return BOT_API_KEY_CLEARED_NAMES.includes(upper) || BOT_API_KEY_CLEARED_PREFIXES.some((p) => upper.startsWith(p));
}

/** The env one claude spawn runs on: the inherited env with the sign-in
 *  applied. A Claude API key (a bot the owner set to one) clears every
 *  inherited provider, endpoint and credential variable and runs on wmux's
 *  own config folder; anything else drops an ambient ANTHROPIC_API_KEY so
 *  the session stays on the subscription. `launchEnv` (the account the turn
 *  runs on) goes on top. A bot's turn and its memory tidy-up
 *  (factory/botMemoryTidyRun.ts) both build theirs here. Pure. */
export function claudeTurnEnv(
  base: Readonly<Record<string, string | undefined>>,
  auth: { mode: 'subscription' } | { mode: 'apiKey'; apiKey: string },
  launchEnv: Readonly<Record<string, string>>,
  configDir: string | null,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...base };
  if (auth.mode === 'apiKey') {
    // The owner's key goes to Anthropic's own API only: nothing inherited
    // that could pick another provider, endpoint or credential survives.
    for (const name of Object.keys(env)) if (clearedForBotApiKey(name)) delete env[name];
  } else {
    // Zero-API: never let an ambient key flip the session onto metered API auth.
    delete env.ANTHROPIC_API_KEY;
  }
  Object.assign(env, launchEnv);
  if (auth.mode === 'apiKey') {
    // wmux's own config folder, over any account's: accounts are
    // subscription sign-ins.
    if (configDir) env.CLAUDE_CONFIG_DIR = configDir;
    env.ANTHROPIC_API_KEY = auth.apiKey;
  }
  return env;
}

/** The claude config folder a bot on an API key runs on: wmux's own, empty
 *  of the owner's config. claude reads its global config (and its `env`
 *  block, applied after ours) from `<CLAUDE_CONFIG_DIR>/.claude.json` when
 *  that variable is set, never `~/.claude.json`, so nothing the owner (or a
 *  tool) wrote there can send the key elsewhere. */
export function botApiKeyConfigDir(wmuxDir: string): string {
  return path.join(wmuxDir, 'factory', 'claude-api-config');
}

/** Create it (0700) and return it. Throws when it cannot be. */
export function ensureBotApiKeyConfigDir(wmuxDir: string): string {
  const dir = botApiKeyConfigDir(wmuxDir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch { /* Windows: ACLs, not modes */ }
  return dir;
}

// ─── Injectable SDK seam ─────────────────────────────────────────────────────

/** The shape the adapter needs from an SDK `query()` result: an async iterable
 *  of raw messages plus a best-effort `interrupt()`. The real `Query` satisfies
 *  this; a test passes a fake. */
export interface SdkQueryHandle extends AsyncIterable<RawSdkMessage> {
  interrupt?: () => Promise<unknown> | void;
}

/** One-shot-per-PROCESS guard for the M3 capability log (#2b): the FIRST
 *  rate-limit event of the process logs an allowlisted shape (never a token) so
 *  we can empirically confirm the owner's claude build emits these frames + their
 *  runtime shape; every later limit event is silent, so an api_retry burst never
 *  floods the main log. Module scope = per process, exactly the intent. */
let loggedFirstLimitShape = false;
/** Test-only reset so the one-shot guard doesn't leak across suites. */
export function __resetLimitShapeLogForTests(): void {
  loggedFirstLimitShape = false;
}

/** Log the FIRST limit event's shape once per process (the §6-4 capability
 *  proof). Allowlisted fields only — every field here is a safe enum/number,
 *  never a token, and we never log the raw SDK frame. */
function logFirstLimitShape(ev: Extract<BrainEvent, { type: 'limit' }>): void {
  if (loggedFirstLimitShape) return;
  loggedFirstLimitShape = true;
  console.log(
    '[deck] first rate-limit event observed (capability confirmation):',
    JSON.stringify({
      status: ev.status,
      window: ev.window ?? null,
      resetsAtMs: ev.resetsAtMs ?? null,
      utilization: ev.utilization ?? null,
      attempt: ev.attempt ?? null,
      maxRetries: ev.maxRetries ?? null,
    }),
  );
}

/** A streaming-input user message (the SDK's SDKUserMessage, the fields we send). */
export interface SdkUserMessage {
  type: 'user';
  message: { role: 'user'; content: Array<Record<string, unknown>> };
  parent_tool_use_id: null;
  session_id: string;
  /** A message written into a running turn (openInput.ts). */
  uuid?: string;
  priority?: 'next';
}

export type SdkQueryFn = (params: {
  /** A string is one text-only user message; the iterable form carries
   *  image blocks (a bot turn on an owner message with photos). */
  prompt: string | AsyncIterable<SdkUserMessage>;
  options?: Record<string, unknown>;
}) => SdkQueryHandle;

/**
 * One user message of image blocks then the text, as a single-use iterable:
 * the SDK writes it to the CLI as the string path does a text message, waits
 * for the turn's result (a bot has canUseTool and MCP), then closes input.
 * Build one per attempt — an iterable is consumed by its query.
 */
export function imagePrompt(text: string, images: ReadonlyArray<BrainImage>): AsyncIterable<SdkUserMessage> {
  const message = userMessage(text, images);
  return {
    async *[Symbol.asyncIterator]() {
      yield message;
    },
  };
}

function userMessage(text: string, images: ReadonlyArray<BrainImage>): SdkUserMessage {
  return {
    type: 'user',
    message: {
      role: 'user',
      content: [
        ...images.map((img) => ({ type: 'image', source: { type: 'base64', media_type: img.mediaType, data: img.data } })),
        { type: 'text', text },
      ],
    },
    parent_tool_use_id: null,
    session_id: '',
  };
}

// ─── SDK loading (dev vs packaged) ───────────────────────────────────────────
//
// The packaged app ships NO node_modules (forge `ignore` keeps only /.vite), so
// a static import of the SDK — marked `external` in vite.main.config because it
// self-spawns a CLI — would crash the main bundle at load. Instead the SDK is
// copied to resources/claude-agent-sdk via forge extraResource (3.8 MB of pure
// JS, zero runtime deps) and loaded lazily:
//   dev      → import('@anthropic-ai/claude-agent-sdk') resolves from
//              node_modules as usual;
//   packaged → dynamic import of resources/claude-agent-sdk/sdk.mjs.
// Lazy also means the deck costs nothing until the first brain turn.
let cachedSdkQueryFn: SdkQueryFn | null = null;

export async function loadSdkQueryFn(): Promise<SdkQueryFn> {
  if (cachedSdkQueryFn) return cachedSdkQueryFn;
  if (app.isPackaged) {
    const sdkPath = path.join(process.resourcesPath, 'claude-agent-sdk', 'sdk.mjs');
    const mod = (await import(pathToFileURL(sdkPath).href)) as { query: SdkQueryFn };
    // Each call is a paneless Claude run, for idle rises (usage/idleRise.ts).
    cachedSdkQueryFn = trackedQueryFn(mod.query, 'sdk query');
    return cachedSdkQueryFn;
  }
  const mod = (await import('@anthropic-ai/claude-agent-sdk')) as unknown as { query: SdkQueryFn };
  cachedSdkQueryFn = trackedQueryFn(mod.query, 'sdk query');
  return cachedSdkQueryFn;
}

// ─── claude executable resolution ────────────────────────────────────────────
//
// The deck targets the USER'S OWN claude install (the SDK platform package's
// vendored binary is too heavy to ship). Resolution lives in one shared module
// so Moa and the first-run wizard agree on whether claude is installed.
import { resolveClaudeExecutable } from '../claude/resolveClaudeExecutable';
import { resolveClaudeLaunch } from '../claude/resolveClaudeLaunch';

/** The SDK's warning that bare `allowedTools` names bypass `canUseTool`. */
export const CAN_USE_TOOL_SHADOWED = 'CLAUDE_SDK_CAN_USE_TOOL_SHADOWED';
let shadowedWarned = false;

/**
 * Run `fn` (one SDK `query()` call) with the SDK's CAN_USE_TOOL_SHADOWED
 * warning let through once per process. The warning is by design here: the
 * bare `mcp__wmux__*` names in `allowedTools` are meant to skip `canUseTool`
 * (the D2 auto-allow list below); `canUseTool` gates only what is left (the
 * Write sandbox, a bot's repository reads). The SDK warns on every `query()`,
 * that is every brain and bot turn, and a plain Node warning is never
 * deduplicated. Only that code is filtered, and only during the synchronous
 * call; every other warning passes. Exported for tests.
 */
export function withShadowedWarningOnce<T>(fn: () => T, proc: Pick<NodeJS.Process, 'emitWarning'> = process): T {
  const original = proc.emitWarning;
  const filtered = function (this: unknown, warning: string | Error, ...rest: unknown[]): void {
    const opts = rest[0];
    const code = opts && typeof opts === 'object' ? (opts as { code?: unknown }).code : rest[1];
    if (code === CAN_USE_TOOL_SHADOWED) {
      if (shadowedWarned) return;
      shadowedWarned = true;
    }
    (original as (...a: unknown[]) => void).call(proc, warning, ...rest);
  };
  proc.emitWarning = filtered as NodeJS.Process['emitWarning'];
  try {
    return fn();
  } finally {
    if (proc.emitWarning === filtered) proc.emitWarning = original;
  }
}

/** Tests only. */
export function __resetShadowedWarningForTesting(): void {
  shadowedWarned = false;
}
export { resolveClaudeExecutable, resolveClaudeLaunch };

/** GLM / Z.ai (or any Anthropic-compatible) endpoint profile. When set, the
 *  same adapter targets a different backend purely via env — the review-team
 *  pattern. Phase 2 exposes only the default Claude profile; this exists so the
 *  swap is an env choice, not a code fork. */
export interface BrainEndpointProfile {
  baseUrl?: string;
  authToken?: string;
}

export interface ClaudeSdkAdapterDeps {
  /** SDK `query` — injected so the normalization can be tested with a fake and
   *  no live model / subprocess. Defaults to the real SDK. */
  queryFn?: SdkQueryFn;
  /** Absolute path to the wmux MCP stdio bundle. Defaults to the resolver. */
  mcpBundlePath?: string | null;
  /** Tool allow-list (see DEFAULT_ALLOWED_TOOLS / D2). */
  allowedTools?: string[];
  /** Model id; defaults to the SDK default (subscription's default model). */
  model?: string;
  /** Effort level (SDK `options.effort` -> claude `--effort`); absent = default. */
  effort?: ClaudeEffort;
  /** Per-turn ceiling on agentic tool loops. */
  maxTurns?: number;
  /** Non-default backend (GLM/Z.ai). Omit for Claude subscription. */
  profile?: BrainEndpointProfile;
  /** Durable-memory loader (M1a/M1c) — returns the formatted block injected
   *  into the first turn alongside the fleet context, or '' for nothing.
   *  Injected so tests control it; defaults to loadCommanderMemory, which
   *  layers this workspace's partition (memory/<workspaceId>/) on top of the
   *  shared global memory (memory/_global/) — see deps.workspaceId. */
  loadMemory?: () => string;
  /** The one workspace this orchestrator serves (M1.5). Bound into the
   *  commander token so `deck.resolvePaneRoute` confines this brain's
   *  explicit-pane targeting to its own workspace. Omitted/empty → the token
   *  resolves nothing (fail closed). This is also where M1c's per-workspace
   *  memory partition loads from. */
  workspaceId?: string;
  /** Root of the memory store the Write sandbox confines the brain to (M1b).
   *  Injected so tests stay hermetic (never the developer's real ~/.wmux);
   *  defaults to commanderMemory.getMemoryRootDir(), resolved lazily only when
   *  the permission callback actually fires. */
  memoryRoot?: string;
  /** Full-power mode (BYOB design 2026-07-16, approach A): load the user's
   *  Claude Code ecosystem — skills, CLAUDE.md, hooks — into brain turns via
   *  `settingSources` + the claude_code system-prompt preset. Default false
   *  (raw mode): every cost documented on `settingSources: []` (hook storms,
   *  self-wake feedback, personal hooks in brain turns) comes back when this
   *  is on, which is why it is a per-user OPT-IN toggle, never a default.
   *  v1 is conservative: the canUseTool Write sandbox, DISALLOWED_TOOLS, and
   *  strictMcpConfig all stay in force — skills that need Bash/Write/other
   *  MCP servers will be denied by the same gates as before.
   *
   *  Boundary analysis (review round 1): loading the user's settings also
   *  loads their OWN permission allow-rules, decided BEFORE the canUseTool
   *  callback — an allow-rule can therefore preempt the sandbox for any tool
   *  that is not hard-disallowed. Consequences baked into buildOptions:
   *  full power hard-disallows Write (memory persistence is unavailable
   *  while the toggle is ON — the one layer settings cannot shadow) and sets
   *  disableSkillShellExecution so a skill's inline-shell syntax cannot
   *  execute outside the tool gates. Remaining allow-rule surface is the
   *  read-only tool family — the user's own explicit grant to themselves.
   *  Hooks are the user's own code and run outside any wmux sandbox, exactly
   *  as in their own Claude Code sessions — stated in the toggle copy. */
  fullPower?: boolean;
  /** Agent factory bot mode. The session runs as this bot: a bot token
   *  (mintBotToken) handed to the MCP child in a fresh 0600 file per turn
   *  (never the environment), the MCP server in `--bot=<role>` mode, no
   *  built-in tools at all (`tools: []`), every permission prompt denied, no
   *  filesystem settings, its own memory only (factory/botMemory.ts), and
   *  `cwd` as the session's working directory (the bot's own empty folder). `allowedTools` should be the
   *  role's MCP tools; `fullPower` is ignored. With `repoRoot` the session
   *  also holds Read, Grep and Glob, each call decided by main inside that
   *  repository (factory/botRepoRead.ts). `auth` says how the bot signs in
   *  to Claude, read on every turn (absent: the subscription), and
   *  `onAuthSeen` is told the sign-in the session reported (factory/
   *  claudeApiKey.ts). With `exec` reporting the OS sandbox available, and
   *  the owner's switch for the bot on (factory/botCommandRules.ts), the
   *  session also holds Bash, sandboxed to its work folder and decided by main
   *  on every call (factory/botExec.ts). With `folder` it holds the file tools
   *  there, sandbox or not (factory/botFiles.ts). */
  bot?: BotDeps;
}

/** Bot mode's deps (ClaudeSdkAdapterDeps.bot). */
export interface BotDeps {
  binding: BotBinding;
  cwd: string;
  wmuxDir?: string;
  repoRoot?: string;
  auth?: () => BotClaudeAuth;
  onAuthSeen?: (apiKeySource: string) => void;
  /** Whether this bot's commands can run in the OS sandbox, asked once per
   *  turn (factory/botExecSandbox.ts probeBotExecSupport). Absent, or not
   *  ok: no Bash. */
  exec?: () => Promise<BotExecSupport> | BotExecSupport;
  /** The bot's work folder (factory/botWorkFolder.ts), made when it has none:
   *  asked when a turn starts, never in a guest's wake or a look around.
   *  Absent, or not ok: no file tools there and no commands. */
  folder?: () => WorkFolder;
  /** The folders the owner connected to the bot (factory/connectedFolders.ts),
   *  read when a turn with a work folder, or a look around, starts and again
   *  on every call. */
  connected?: () => readonly ConnectedFolder[];
  /** Every bot's connected folders: closed to commands. */
  closedToCommands?: () => readonly string[];
  /** Told that claude did not start with the sandbox on (the turn is then
   *  run again without the command tools), with the version `exec` gave. */
  onExecFailed?: (version: string) => void;
  /** Claude config folders of the owner's accounts (kept out of commands'
   *  reach). Default: the account store's. */
  accountConfigDirs?: () => string[];
  /** Whether a command past the floor but off the bot's list goes to the
   *  command reviewer (factory/botCommandReviewer.ts), read on every such
   *  command. Absent: never (it is refused). */
  commandReviewer?: () => boolean;
  /** The owner's switch for the bot's own web searches (factory/botWeb.ts):
   *  read when a turn starts, and again on every call. Absent: off. */
  web?: () => boolean;
  /** The apps the owner gave the bot (factory/appAsks.ts): read when a turn
   *  starts. None: it has no app_ask. */
  apps?: () => readonly { id: string; name: string }[];
  /** Take one of the bot's web searches of the day; false when used up. */
  takeSearch?: (peek?: boolean) => boolean;
}

// ─── Permission defaults (D2) ────────────────────────────────────────────────
//
// D2: auto-allow every READ tool + pane_split + terminal_send/read + the
// channel/A2A messaging tools. The DESTRUCTIVE tools a commander did not create
// (pane_close / surface_close / workspace teardown) are DELIBERATELY OMITTED:
// a tool absent from `allowedTools` is auto-DENIED by the SDK, which for Phase 2
// is exactly the guardrail we want. The inline approval UI that would let the
// human grant those case-by-case is DEFERRED TO PHASE 3 (see the impl plan's
// "deferred" section) — until then the brain simply cannot close panes.
//
// company_* (paid "wmux max") and the browser_* automation suite are out of
// scope and intentionally excluded — the deck orchestrates the terminal fleet,
// not the paid company surface or headless browsers.
const WMUX = (t: string): string => `mcp__wmux__${t}`;

// BYOB P4: derived from the commander surface SSOT (shared/commanderSurface),
// which is the SAME list the MCP child registers in --commander mode and the
// PermissionEnforcer's allow lane is invariant-tested against — the SDK
// auto-allow list and the actually-registered surface cannot drift. The
// literal list below is retained as documentation + a change-review speed
// bump: the test suite asserts it equals the derivation.
export const DEFAULT_ALLOWED_TOOLS_FROM_SURFACE: string[] = [
  ...COMMANDER_TOOL_SURFACE,
  ...COMMANDER_ONLY_TOOLS,
].map(WMUX);

export const DEFAULT_ALLOWED_TOOLS: string[] = [
  // Read / observe — the whole family.
  WMUX('pane_list'),
  WMUX('pane_get_metadata'),
  WMUX('pane_metadata'),
  WMUX('surface_list'),
  WMUX('workspace_list'),
  WMUX('terminal_read'),
  WMUX('terminal_read_events'),
  WMUX('wmux_search_panes'),
  WMUX('wmux_events_poll'),
  WMUX('channel_list'),
  WMUX('channel_read'),
  WMUX('channel_unread'),
  WMUX('channel_get_members'),
  WMUX('a2a_discover'),
  WMUX('a2a_whoami'),
  WMUX('a2a_task_query'),
  WMUX('fleet_triage'),
  // Spawn + drive panes (create is allowed; close/teardown is NOT — P3 gate).
  WMUX('pane_split'),
  WMUX('pane_focus'),
  WMUX('pane_set_metadata'),
  // #977 — layout, not teardown: stash takes a pane off the screen and keeps
  // its session running. pane_unstash has to be here because pane_focus is:
  // a stashed target answers focus with a PANE_STASHED error naming unstash.
  WMUX('pane_stash'),
  WMUX('pane_unstash'),
  WMUX('surface_new'),
  WMUX('terminal_send'),
  WMUX('terminal_send_key'),
  // Fan out into N isolated worktrees — create-only; the approval prompt runs
  // only when the operator turned it on (see commanderSurface).
  WMUX('fanout_start'),
  // Channel + A2A messaging — the orchestrator's comms bus.
  WMUX('channel_create'),
  WMUX('channel_post'),
  WMUX('channel_join'),
  WMUX('channel_leave'),
  WMUX('channel_invite'),
  WMUX('channel_ack'),
  WMUX('channel_mission_start'),
  WMUX('channel_mission_close'),
  WMUX('a2a_task_send'),
  WMUX('a2a_task_update'),
  WMUX('a2a_task_cancel'),
  WMUX('a2a_broadcast'),
  WMUX('a2a_set_skills'),
  WMUX('send_message'),
  // Commander-only (never in full/core): the task ledger read. A pure read of
  // the brain's own rows, so it auto-allows like the other observe tools.
  WMUX('ledger_list'),
  // The brain-scoped ledger_update (commander variant): it can only move the
  // brain's OWN tasks, and `completed` is refused server-side without a
  // system-recorded passing gate or a logged force+reason.
  WMUX('ledger_update'),
  // Commander-only: the task lifecycle. Auto-allowed for the same reason
  // fanout_start is — every one of them is scoped server-side to a task the
  // brain's own workspace owns, and the two destructive ones (task_close,
  // task_pr) raise their own human approval prompt in the handler, which
  // `allowedTools` cannot and does not shortcut.
  WMUX('task_gate_run'),
  WMUX('task_gate_cancel'),
  WMUX('task_adopt'),
  WMUX('task_close'),
  WMUX('task_pr'),
  WMUX('git_status'),
  WMUX('git_log'),
  WMUX('gh_pr_view'),
];

// Built-in CLI tools the orchestrator must NEVER hold. `allowedTools` only
// AUTO-ALLOWS — everything else goes through the permission system, which
// held for Bash/Edit in live use (denied, verified in a real transcript) but
// NOT for the built-in subagent tools: `Agent`/`Task` executed without any
// approval, and the brain used them to fake "spawned a Claude agent in bypass
// mode" theater instead of driving a real wmux pane (it even typed a fake
// prompt string into the pane with terminal_send). Disallowing is a hard
// fail-closed: the tool does not exist for this session, no permission path.
// The remaining file/shell tools ride along as defense-in-depth — Bash never,
// and the other editors have no memory-write use.
//
// Write is DELIBERATELY ABSENT here (M1b): it is now governed by the
// canUseTool sandbox (commanderToolSandbox) instead of hard-disallowed, so the
// brain can persist what it learns into its own memory folders — and nowhere
// else. It stays OUT of DEFAULT_ALLOWED_TOOLS too, because allowedTools would
// bypass the sandbox; Write must flow through the permission callback.
export const DISALLOWED_TOOLS: string[] = [
  'Agent',
  'Task',
  'Bash',
  'Edit',
  'MultiEdit',
  'NotebookEdit',
];

/** Built-in tools no bot ever holds, whatever else it is given. */
export const BOT_DISALLOWED_TOOLS: readonly string[] = ['Agent', 'Task', 'MultiEdit', 'NotebookEdit', 'WebFetch'];

/** The built-in tools a bot may be given (repository reads, its work
 *  folder's file tools, Bash, and web search). */
const BOT_GRANTABLE_TOOLS: readonly string[] = [...BOT_FILE_TOOLS, ...BOT_EXEC_TOOLS, BOT_WEB_SEARCH_TOOL];

/** What a bot that may run commands is told (the rest is decided by main). */
export const BOT_EXEC_PROMPT =
  'Commands: in a turn the owner started (their message or the run button) you may run small read-only shell commands with Bash. They start in your work folder, sandboxed, with no network, no credentials and nothing of the home folder or another drive but your work folder; wmux refuses anything not on your command list unless its command reviewer judges it a small task there. Words are taken literally: globs, braces and ~ do not expand (name files plainly, quote odd characters). Commands cannot read a repository: read yours with Read, Grep and Glob, not git. Changing the repository, builds and tests stay a worker\'s (fan-out).';

const WEB_READ_TOOL = 'mcp__wmux__web_read';
const APP_ASK_TOOL = 'mcp__wmux__app_ask';
const FOLDER_MOVE_TOOL = 'mcp__wmux__folder_move';
const FOLDER_PROPOSE_TOOL = 'mcp__wmux__folder_propose';

/** What a built-in tool's result is replaced with when it is withheld. claude
 *  takes a replacement only in the tool's own shape and otherwise goes on
 *  with the original, as it does when a hook fails (seen in 2.1.358; ending
 *  the turn instead only puts it off to the next one). undefined: a tool whose
 *  result tells the model no content (Write, Edit). Pure. */
export function withheldToolOutput(toolName: string, why: string): unknown {
  const text = `wmux: this result was withheld because ${why}`;
  switch (toolName) {
    case 'Grep': return { mode: 'content', numFiles: 0, filenames: [], content: text, numLines: 1 };
    case 'Glob': return { filenames: [text], durationMs: 0, numFiles: 1, truncated: false };
    case 'Read': return { type: 'text', file: { filePath: '', content: text, numLines: 1, startLine: 1, totalLines: 1 } };
    case 'Bash': return { stdout: text, stderr: '', interrupted: false, isImage: false };
    case BOT_WEB_SEARCH_TOOL: return { query: '', results: [text], durationSeconds: 0 };
    case 'Write':
    case 'Edit': return undefined;
    default: return text;
  }
}

/** A bot's disallowed list: BOT_DISALLOWED_TOOLS plus every grantable tool
 *  it was not given. Pure. */
export function botDisallowedTools(granted: readonly string[]): string[] {
  return [...BOT_DISALLOWED_TOOLS, ...BOT_GRANTABLE_TOOLS.filter((t) => !granted.includes(t))];
}

const DEFAULT_MAX_TURNS = 48;
/** How long a stopped turn's claude has to end by itself; then the SDK ends
 *  it: its input closed, and killed when it is still there after that. */
export const STOP_GRACE_MS = 5_000;

/**
 * Resolve the wmux MCP stdio bundle the brain mounts. Mirrors
 * McpRegistrar.getMcpScriptPath: packaged → resources/mcp-bundle/index.js (with
 * the legacy fallback); dev → dist/mcp/mcp/entry.js (the stdio boot; index.js is
 * now a side-effect-free factory), walking up a few parents so a worktree /
 * nested cwd still finds the repo's build output. Returns null when
 * no bundle exists (the deck then runs the brain with NO fleet tools, rather
 * than crashing — surfaced as a startup warning by the caller).
 */
export function resolveMcpBundlePath(): string | null {
  if (app.isPackaged) {
    const bundlePath = path.join(process.resourcesPath, 'mcp-bundle', 'index.js');
    if (fs.existsSync(bundlePath)) return bundlePath;
    const legacyPath = path.join(process.resourcesPath, 'mcp', 'mcp', 'index.js');
    if (fs.existsSync(legacyPath)) return legacyPath;
    return null;
  }
  const appPath = app.getAppPath();
  const devPath = path.join(appPath, 'dist', 'mcp', 'mcp', 'entry.js');
  if (fs.existsSync(devPath)) return devPath;
  let current = appPath;
  for (let i = 0; i < 5; i++) {
    const parent = path.resolve(current, '..');
    if (parent === current) break;
    const candidate = path.join(parent, 'dist', 'mcp', 'mcp', 'entry.js');
    if (fs.existsSync(candidate)) return candidate;
    current = parent;
  }
  return null;
}

// ─── Adapter ─────────────────────────────────────────────────────────────────

export class ClaudeSdkAdapter implements BrainAdapter {
  private readonly queryFn: SdkQueryFn | null;
  private readonly mcpBundlePath: string | null;
  private readonly allowedTools: string[];
  /** BYOB approach A — see ClaudeSdkAdapterDeps.fullPower. */
  private readonly fullPower: boolean;
  private readonly model?: string;
  private readonly effort?: ClaudeEffort;
  private readonly maxTurns: number;
  private readonly profile?: BrainEndpointProfile;
  private readonly loadMemory: () => string;
  /** The one workspace this brain serves — gates the Write sandbox's
   *  per-workspace partition (M1b). */
  private readonly _workspaceId?: string;
  /** Memory-store root the Write sandbox confines the brain to (M1b). Undefined
   *  → resolve getMemoryRootDir() lazily in the callback (keeps mocked tests
   *  that never fire canUseTool from needing that export). */
  private readonly _memoryRoot?: string;

  private _sessionId: string | null = null;
  /** M3: the account this session's CURRENT turn launched on — captured in
   *  buildEnv (per-turn spawn) so a `limit` event is stamped with the account the
   *  subprocess actually runs on, not whatever the binding says at emit time (a
   *  mid-turn rebind can't misattribute — 3-way review P1). Null when the session
   *  runs on the default credential (no bound account, or its dir was missing). */
  private _launchAccountId: string | null = null;
  /** The account this conversation runs on: an account id, null for the
   *  default login, undefined when unknown (a session saved before accounts
   *  were recorded). Decided when a conversation starts and kept for every
   *  resume — even across a rebind — since the transcript lives in that
   *  config dir (#2029). */
  private _conversationAccountId: string | null | undefined = undefined;
  /** Interrupts so far: one that comes before the prompt is sent has no
   *  handle to stop, so send() compares and does not send it. */
  private _stops = 0;
  /** This attempt's web gate, when the bot may search (applyWebTool). */
  private _webGate: BotWebGate | null = null;
  private _resumeUnvalidated = false;
  private _systemPrompt?: string;
  private _fleetContext?: string;
  /** One-shot context (memory + fleet snapshot) goes into the FIRST composed
   *  prompt only. A resume-fallback retry re-sends the same composed prompt,
   *  so the flag lives here, not in the retry loop. */
  private _contextInjected = false;
  private _active: SdkQueryHandle | null = null;
  /** Ends the running turn's claude. */
  private _end: AbortController | null = null;
  /** The running turn's open input, when it takes messages. */
  private _input: OpenInput | null = null;
  /** See BrainAdapter.resumeAt. */
  private _resumeAt: string | null = null;
  private _disposed = false;
  /** Per-spawn trust token (commanderTrust) — injected into the MCP env so
   *  terminal routing can grant this brain pane targeting WITHIN its own
   *  workspace (M1.5 confinement). */
  private readonly _commanderToken: string;
  /** Bot mode (see ClaudeSdkAdapterDeps.bot). */
  private readonly bot?: BotDeps;
  /** Bot mode: how this turn signs in (resolved at its start). */
  private _turnAuth: BotClaudeAuth = { mode: 'subscription' };
  /** Bot mode on an API key: this turn's own claude config folder. */
  private _turnConfigDir: string | null = null;
  /** Bot mode: the sign-in this conversation runs on. Its transcript lives
   *  in that sign-in's config folder, so a turn on the other one starts a
   *  new conversation. Undefined: not known yet (a saved one). */
  private _conversationAuthMode: 'subscription' | 'apiKey' | undefined = undefined;
  /** Bot mode: the current turn's token hand-off file, removed when the turn ends. */
  private _handoff: BotTokenHandoff | null = null;
  /** Bot mode: this turn may run commands (the sandbox is available). */
  private _turnExec = false;
  /** Bot mode: this turn's work folder, or null (no file tools there). */
  private _turnFolder: { path: string; again: boolean } | null = null;
  /** Bot mode: this turn's connected folders (none without a work folder, but
   *  in a look around). */
  private _turnConnected: readonly ConnectedFolder[] = [];
  /** Bot mode: the folders this turn's sandbox closes to its commands. */
  private _turnClosed: ReadonlySet<string> = new Set();
  /** The claude version `exec` reported for this turn. */
  private _turnExecVersion = '';

  constructor(deps: ClaudeSdkAdapterDeps = {}) {
    this.queryFn = deps.queryFn ?? null;
    this.mcpBundlePath =
      deps.mcpBundlePath !== undefined ? deps.mcpBundlePath : resolveMcpBundlePath();
    this.bot = deps.bot ? { ...deps.bot, binding: { ...deps.bot.binding } } : undefined;
    this.fullPower = this.bot ? false : deps.fullPower ?? false;
    // A bot holds exactly its role's MCP tools unless told otherwise.
    this.allowedTools = deps.allowedTools
      ?? (this.bot ? [...SHARED_SURFACE.tools].map(WMUX) : DEFAULT_ALLOWED_TOOLS);
    this.model = deps.model;
    this.effort = deps.effort;
    this.maxTurns = deps.maxTurns ?? DEFAULT_MAX_TURNS;
    // A bot never takes an endpoint profile: its sign-in is the owner's bot
    // setting alone (an API key must reach Anthropic, nowhere else).
    this.profile = this.bot ? undefined : deps.profile;
    // Default loader layers both partitions for THIS workspace (M1c). Bound to
    // deps.workspaceId at construction so the brain only ever sees its own
    // workspace's memory plus the shared global partition. A bot loads its
    // own notes and the owner's profile instead (factory/botMemory.ts).
    const bot = this.bot;
    this.loadMemory = deps.loadMemory ?? (bot ? () => loadBotMemory(bot.wmuxDir, bot.binding) : () => loadCommanderMemory({ workspaceId: deps.workspaceId }));
    this._workspaceId = this.bot ? this.bot.binding.workspaceId : deps.workspaceId;
    this._memoryRoot = deps.memoryRoot;
    // An empty binding registers an unroutable token — fail closed rather
    // than fleet-wide when a caller forgets the workspace. A bot's token is
    // bound to its {workspaceId, botId, role} (mintBotToken throws on a
    // malformed binding).
    this._commanderToken = this.bot
      ? mintBotToken(this.bot.binding)
      : mintCommanderToken(deps.workspaceId ?? '');
  }

  get sessionId(): string | null {
    return this._sessionId;
  }

  get resumeAt(): string | null {
    return this._resumeAt;
  }

  add(id: string, text: string): boolean {
    return this._input?.add(id, text) === true;
  }

  get conversationAccountId(): string | null | undefined {
    return this._conversationAccountId;
  }

  /** Whether a wmux MCP bundle was resolved (fleet tools available). The caller
   *  surfaces a warning when false. */
  get hasFleetTools(): boolean {
    return !!this.mcpBundlePath;
  }

  start(opts: BrainStartOptions): void {
    this._systemPrompt = opts.systemPrompt ?? '';
    this._fleetContext = opts.fleetContext;
    this._contextInjected = false;
    // P3a: seed a persisted session id so the FIRST turn already resumes. The
    // id is unvalidated until a turn completes against it — send() falls back
    // to a fresh session when the claude side no longer knows it (transcript
    // GC'd, different machine, …) instead of bricking the commander.
    if (opts.resumeSessionId) {
      this._sessionId = opts.resumeSessionId;
      this._resumeUnvalidated = true;
      this._conversationAccountId = opts.resumeAccountId;
      this._resumeAt = opts.resumeAt ?? null;
    }
  }

  /**
   * Build the spawn environment. Forces subscription auth by DROPPING
   * ANTHROPIC_API_KEY (Options.env replaces the child env, so we spread
   * process.env then unset the key). A GLM/Z.ai profile injects the compatible
   * base-url / auth-token overrides. A bot the owner set to a Claude API key
   * gets the saved key instead (this turn's `_turnAuth`); nothing else does.
   */
  private buildEnv(launch: Extract<BackgroundLaunch, { kind: 'run' }>): Record<string, string | undefined> {
    const auth = this.bot && this._turnAuth.mode === 'apiKey' ? this._turnAuth : { mode: 'subscription' as const };
    // Multi-account (M0): the orchestrator brain is a claude spawn that bypasses
    // the PTY path, so it applies the account send() resolved for this turn
    // (the binding, or the account quota rotation chose) — otherwise it
    // silently runs on the default account (Codex 3-way review P1).
    const env = claudeTurnEnv(process.env, auth, launch.env, this._turnConfigDir);
    // Capture the account the session ACTUALLY launches on for this turn — null
    // when no account env was applied (default credential). Used to stamp limit
    // events (M3 §1a).
    this._launchAccountId = launch.accountId;
    if (auth.mode === 'apiKey') return env;
    if (this.profile?.baseUrl) env.ANTHROPIC_BASE_URL = this.profile.baseUrl;
    if (this.profile?.authToken) env.ANTHROPIC_AUTH_TOKEN = this.profile.authToken;
    return env;
  }

  private buildOptions(launch: Extract<BackgroundLaunch, { kind: 'run' }>): Record<string, unknown> {
    const options: Record<string, unknown> = {
      env: this.buildEnv(launch),
      maxTurns: this.maxTurns,
      // Full power additionally auto-allows the Skill tool — invoking a skill
      // is the point of the mode, and the skill's INNER tool calls still hit
      // the same gates as everything else (disallowedTools kills Agent/Task,
      // canUseTool sandboxes Write, Bash stays deny-by-default).
      allowedTools: this.fullPower ? [...this.allowedTools, 'Skill'] : this.allowedTools,
      // Hard-remove the built-in subagent/file/shell tools (see
      // DISALLOWED_TOOLS): allowedTools alone only skips permission prompts,
      // and Agent/Task run WITHOUT one.
      //
      // Full power additionally hard-disallows Write (Codex/self review,
      // round 1): loading the user's settings loads their permission
      // allow-rules, and an allow-rule is decided BEFORE canUseTool — so a
      // personal `Write(...)` rule would silently preempt the memory-folder
      // sandbox. disallowedTools outranks any allow-rule, so this is the one
      // layer filesystem settings cannot shadow. The accepted cost: the brain
      // cannot persist memory notes while full power is ON (documented; the
      // raw-mode sandbox path is unchanged).
      disallowedTools: this.fullPower ? [...DISALLOWED_TOOLS, 'Write'] : DISALLOWED_TOOLS,
      // M1b: the ONE gate for the brain's Write hand. Fires for every tool not
      // auto-allowed via allowedTools; the sandbox permits Write only into the
      // brain's own `.md` memory folders and denies everything else. Wrapped in
      // try/catch → deny so a thrown callback can never kill a live turn (the
      // SDK's string-prompt path opens a bidirectional stdio control channel —
      // `--input-format stream-json` is always set — so canUseTool works with
      // our plain-string prompt; no streaming-input conversion needed).
      canUseTool: async (toolName: string, input: Record<string, unknown>) => {
        try {
          const memoryRoot = this._memoryRoot ?? getMemoryRootDir();
          return evaluateCommanderToolPermission(toolName, input, {
            memoryRoot,
            workspaceId: this._workspaceId,
          });
        } catch {
          return { behavior: 'deny' as const, message: 'orchestrator permission check failed' };
        }
      },
      // Only the wmux MCP server; no ambient project/user MCP config is loaded.
      strictMcpConfig: true,
      // RAW MODE (default): load NO filesystem settings. The SDK default is
      // ['user','project','local'] (verified in sdk.mjs), which made every
      // brain turn inherit the USER'S hooks — including the wmux Claude
      // plugin's own PostToolUse/Stop bridge. Net effect: each orchestrator
      // tool call spawned a ~110ms node bridge process (hook storm, CPU
      // stutter under event-push wakes), the brain's Stop re-entered
      // hooks.signal as a phantom agent event (self-wake feedback risk when
      // main inherits WMUX_* env in dev), and the owner's personal hooks ran
      // inside brain turns. The brain's contract is fully explicit already:
      // systemPrompt is injected manually, tools via allowedTools/
      // disallowedTools/canUseTool, MCP via strictMcpConfig.
      //
      // FULL POWER (opt-in toggle, BYOB approach A): the user explicitly
      // accepts those costs to get their skills/CLAUDE.md/hooks in brain
      // turns. 'user' + 'project' only — never 'local'; and note the brain's
      // cwd is pinned to the wmux data dir below, so 'project' resolves
      // THERE (usually empty), not to any user repo: effectively this loads
      // the user-level (~/.claude) ecosystem, which is the feature.
      settingSources: this.fullPower ? ['user', 'project'] : [],
      // Full power: skills/commands may carry Claude Code's inline-shell
      // syntax, which executes DIRECTLY (no Bash tool call) and would bypass
      // disallowedTools/canUseTool entirely (Codex review, round 1). The SDK
      // replaces those commands with a placeholder when this is set — skills
      // stay invocable, their embedded shell does not run. Harmless in raw
      // mode (no skills load), so set unconditionally for defense in depth.
      disableSkillShellExecution: true,
      // P3a: claude keys its session transcripts by cwd, and a packaged
      // Electron app's process.cwd() is the per-version install folder
      // (Squirrel app-x.y.z) — resume would silently break on every update.
      // Pin the brain to the wmux data dir so session storage is stable across
      // app updates, reboots, and launch locations.
      cwd: getWmuxDir(),
    };
    if (this._systemPrompt) {
      // Full power rides the claude_code preset (required for the loaded
      // CLAUDE.md/skill machinery to engage) with the commander identity
      // APPENDED — the brain keeps its policy either way. Raw mode keeps the
      // plain string prompt (no preset, nothing else loads).
      options.systemPrompt = this.fullPower
        ? { type: 'preset', preset: 'claude_code', append: this._systemPrompt }
        : this._systemPrompt;
    }
    if (this.model) options.model = this.model;
    if (this.effort) options.effort = this.effort;
    if (this.mcpBundlePath) {
      // Spawn the MCP bundle with wmux's own Electron binary in Node mode
      // (ELECTRON_RUN_AS_NODE) instead of assuming a `node` on the END USER'S
      // PATH — the packaged app cannot rely on one existing. Works identically
      // in dev (execPath = the dev electron binary).
      // WMUX_DATA_SUFFIX must be threaded EXPLICITLY: the MCP subprocess is
      // spawned by the claude CLI, whose stdio-server spawner only inherits a
      // fixed default env list on win32 — the suffix is not on it. Without
      // this, a suffix-isolated wmux instance's brain would resolve the
      // DEFAULT pipe name and drive the wrong (or a dead) instance.
      const suffixEnv = process.env.WMUX_DATA_SUFFIX
        ? { WMUX_DATA_SUFFIX: process.env.WMUX_DATA_SUFFIX }
        : {};
      options.mcpServers = {
        wmux: {
          type: 'stdio',
          command: process.execPath,
          // COMMANDER_MODE_ARG switches the child to the commander tool
          // surface (P4 Layer 1) — an ARG so it cannot be lost to env
          // stripping; the env token below stays the workspace binding.
          args: [this.mcpBundlePath, COMMANDER_MODE_ARG],
          // WMUX_COMMANDER_TOKEN marks this MCP as the commander's hands: the
          // deck.resolvePaneRoute RPC accepts it and resolves a pane's true
          // owning workspace — but ONLY within the workspace the token is
          // bound to (M1.5 confinement). External callers without the token
          // keep the #163 fail-closed routing unchanged (codex P1).
          env: {
            ELECTRON_RUN_AS_NODE: '1',
            WMUX_COMMANDER_TOKEN: this._commanderToken,
            ...suffixEnv,
          },
        },
      };
    }
    if (this.bot) this.applyBotOptions(options);
    // Resume threads later turns onto the same transcript.
    if (this._sessionId) options.resume = this._sessionId;
    return options;
  }

  /** Bot mode: lock the session to the role's MCP tools (see deps.bot). */
  private applyBotOptions(options: Record<string, unknown>): void {
    const bot = this.bot;
    if (!bot) return;
    // No built-in tool exists in the session (`--tools ""`); the disallow
    // list stays as a second lock.
    options.tools = [];
    // Without the web switch the tool that reads a page is not in the session;
    // without a work folder this turn (switched off, a guest, a look around)
    // the tool that sorts it is not either, nor, without a connected folder it
    // may propose changes in, the one that does that.
    const apps = this.appsNow();
    const missing = [
      ...(this.webOn() ? [] : [WEB_READ_TOOL]),
      ...(apps.length > 0 ? [] : [APP_ASK_TOOL]),
      ...(this._turnFolder ? [] : [FOLDER_MOVE_TOOL]),
      ...(this._turnFolder && this._turnConnected.some((f) => f.access !== 'read') ? [] : [FOLDER_PROPOSE_TOOL]),
    ];
    const held = this.allowedTools.filter((t) => !missing.includes(t));
    options.allowedTools = [...held];
    options.disallowedTools = botDisallowedTools([]);
    options.canUseTool = async () => ({ behavior: 'deny' as const, message: 'bots act only through their wmux tools' });
    options.settingSources = [];
    options.cwd = bot.cwd;
    // The prompts name wmux tools without their MCP prefix; say the exact
    // names, or a model that copies a bare name reaches none of them.
    const naming = botToolNamingRule(held);
    if (naming && typeof options.systemPrompt === 'string') options.systemPrompt = `${options.systemPrompt}\n\n${naming}`;
    if (this._turnFolder && typeof options.systemPrompt === 'string') options.systemPrompt = `${options.systemPrompt}\n\n${botFilesPrompt(this._turnFolder.path, this._turnFolder.again)}`;
    if (this._turnConnected.length > 0 && typeof options.systemPrompt === 'string') options.systemPrompt = `${options.systemPrompt}\n\n${connectedPrompt(this._turnConnected, this._turnFolder !== null)}`;
    if (this._turnExec && typeof options.systemPrompt === 'string') options.systemPrompt = `${options.systemPrompt}\n\n${BOT_EXEC_PROMPT}`;
    if (bot.repoRoot && this.mcpBundlePath && typeof options.systemPrompt === 'string') options.systemPrompt = `${options.systemPrompt}\n\n${BOT_REPO_GIT_PROMPT}`;
    if (bot.repoRoot || this._turnFolder || this._turnConnected.length > 0) this.applyBuiltinTools(options, bot.repoRoot, this._turnFolder?.path ?? null, this._turnExec);
    if (this._turnExec) this.applySandbox(options);
    if (apps.length > 0 && typeof options.systemPrompt === 'string') options.systemPrompt = `${options.systemPrompt}\n\n${appsPrompt(apps)}`;
    this.applyWebTool(options);
    if (missing.length > 0) options.disallowedTools = [...(options.disallowedTools as string[]), ...missing];
    this.applyGuestToolGate(options);
    if (!this.mcpBundlePath) {
      delete options.mcpServers;
      return;
    }
    this._handoff?.dispose();
    this._handoff = writeBotTokenHandoff(bot.binding, this._commanderToken, { dir: bot.wmuxDir });
    options.mcpServers = {
      wmux: {
        type: 'stdio',
        command: process.execPath,
        args: [this.mcpBundlePath, ...this._handoff.mcpArgs],
        env: {
          ELECTRON_RUN_AS_NODE: '1',
          ...(process.env.WMUX_DATA_SUFFIX ? { WMUX_DATA_SUFFIX: process.env.WMUX_DATA_SUFFIX } : {}),
          // The session's API key stays in the session: the MCP child would
          // otherwise inherit it from claude.
          ...(this._turnAuth.mode === 'apiKey' ? { ANTHROPIC_API_KEY: '' } : {}),
        },
      },
      // The repository's commits (factory/botRepoGit.ts): git_show and
      // git_diff in the same root as Read, Grep and Glob, run by main.
      ...(bot.repoRoot
        ? { [BOT_REPO_GIT_SERVER]: createBotRepoGitServer(bot.repoRoot, () => (guestGateProvenance(bot.binding.botId) !== false ? GUEST_TURN_SURFACE_REFUSAL : null)) }
        : {}),
    };
  }

  /** Bot mode with a repository and/or commands: the built-in tools it
   *  holds, every call decided by main.
   *
   *  With a repository: Read, Grep and Glob inside it. The session's cwd
   *  stays the bot's empty folder: claude keys transcripts (resume) by cwd,
   *  and the repository's own claude project (the owner's sessions and
   *  memory there) stays out of the bot's. Relative paths and path-less
   *  searches still land in the repository, because main's PreToolUse
   *  decision rewrites every allowed call to absolute paths under the root.
   *  The Read deny rules keep protected files out of Grep / Glob results.
   *
   *  With a work folder: Read, Grep, Glob, Write and Edit there, decided by
   *  factory/botFiles.ts; a read the repository refuses is tried there. With
   *  commands too (`exec`, the OS sandbox available): Bash, started there,
   *  decided by factory/botExec.ts. One call is decided once: the decision
   *  may mark the conversation or record a file. A command off the bot's
   *  list may go to the command reviewer (one per attempt, so its answers
   *  last one turn: factory/botCommandReviewer.ts).
   *
   *  None of these tools is in allowedTools (an allowed tool skips the
   *  permission path): the PreToolUse hook fires for every call, and
   *  canUseTool repeats the same decision. */
  private applyBuiltinTools(options: Record<string, unknown>, root: string | undefined, folder: string | null, exec: boolean): void {
    const bot = this.bot;
    if (!bot) return;
    const botId = bot.binding.botId;
    const execCtx = {
      botId,
      botDir: folder ?? bot.cwd,
      repoRoot: root,
      attended: () => runningWakeAttended(botId),
      rules: () => botCommandRulesFor(botId),
      enabled: () => botCommandsEnabled(botId),
    };
    const execEnabled = (): boolean => {
      try {
        return execCtx.enabled();
      } catch {
        return false;
      }
    };
    // This turn's command reviewer, on the turn's own sign-in: the env (as
    // the sandbox left it) and claude of these options, read when it is
    // asked, after send() and applySandbox have finished them. It runs in
    // the factory folder, above the bot's: nothing the bot wrote is there.
    const reviewer = exec
      ? new BotCommandReviewer(botId, sdkReviewerAsk({
          query: () => this.queryFn ?? loadSdkQueryFn(),
          base: () => ({
            env: options.env as Record<string, string | undefined> | undefined,
            pathToClaudeCodeExecutable: typeof options.pathToClaudeCodeExecutable === 'string' ? options.pathToClaudeCodeExecutable : undefined,
            cwd: path.join(bot.wmuxDir ?? getWmuxDir(), 'factory'),
            disallowedTools: botDisallowedTools([]),
          }),
        }))
      : null;
    const reviewGate = {
      // Never in a guest's wake (its own gate refuses first; this is a second lock).
      enabled: () => bot.commandReviewer?.() === true && guestGateProvenance(botId) === false,
      attended: execCtx.attended,
      reviewer,
      folder: { botDir: execCtx.botDir },
    };
    type Decision = BotFilesDecision;
    const files: BotFilesContext | null = folder ? { botId, wmuxDir: bot.wmuxDir ?? getWmuxDir(), folder, hidden: bot.cwd, records: getBotFileRecords(bot.wmuxDir) } : null;
    if (files) {
      files.records.settle(botId, files.folder);
      sweepOwnersVersions(files.wmuxDir);
    }
    const stops = this._stops;
    // A repository read never reaches the bots' work folders: what is there
    // may put a mark on the conversation (botFiles.ts).
    const workRoots = (): string[] => [...(folder ? [path.dirname(folder)] : []), ...botWorkRoots()];
    const repoRead = (toolName: string, input: Record<string, unknown>): Decision | null => {
      if (!root) return null;
      const r = evaluateBotRepoRead(toolName, input, root);
      if (r.ok && workRoots().some((w) => touchesWorkFolders(String(toolName === 'Read' ? r.input.file_path : r.input.path), w))) return { ok: false, reason: 'the bots\' work folders are not read as a repository' };
      return r;
    };
    // The folders the owner connected: the turn's, as long as they still are.
    const connected = this._turnConnected;
    const botPlaces = (): string[] => [...new Set(workRoots())];
    const connectedCtx: ConnectedContext | null = connected.length > 0
      ? { botId, records: files?.records ?? getBotFileRecords(bot.wmuxDir), now: () => bot.connected?.() ?? [], closed: botPlaces, enabled: execEnabled }
      : null;
    /** The connected folder a call's path lies in: the deepest place wins, the
     *  repository on a tie. `connectedOnly`: of the connected folders alone. */
    const connectedOf = (toolName: string, input: Record<string, unknown>, connectedOnly = false): ConnectedFolder | null => {
      const given = toolName === 'Read' ? input.file_path : input.path;
      if (connected.length === 0 || typeof given !== 'string' || !path.isAbsolute(given)) return null;
      const places: Array<{ root: string; folder?: ConnectedFolder }> = [...(root && !connectedOnly ? [{ root }] : []), ...(files && !connectedOnly ? [{ root: files.folder }] : []), ...connected.map((f) => ({ root: f.path, folder: f }))];
      return deepest(given, places)?.folder ?? null;
    };
    /** A repository read that touches connected folders leaves on the
     *  conversation what a read there does, also in a turn that has none of
     *  them (a look around, the file tools switched off). */
    const noted = async <D extends Decision | null>(toolName: string, d: D): Promise<D | Decision> => {
      if (!d?.ok || !BOT_REPO_READ_TOOLS.includes(toolName)) return d;
      const why = await noteCoveredFolders(String(toolName === 'Read' ? d.input.file_path : d.input.path), { botId, now: () => bot.connected?.() ?? [], records: files?.records ?? getBotFileRecords(bot.wmuxDir), ...(root ? { repo: root } : {}) });
      return why ? { ok: false, reason: why } : d;
    };
    /** Searches in a connected folder, whose results are checked. */
    const searches = new Map<string, { folder: ConnectedFolder; path: string; file: boolean }>();
    const granted = [...new Set([...(root ? BOT_REPO_READ_TOOLS : []), ...(files ? BOT_FILE_TOOLS : []), ...(connected.length > 0 ? BOT_REPO_READ_TOOLS : []), ...(exec ? BOT_EXEC_TOOLS : [])])];
    const first = async (toolName: string, raw: unknown): Promise<Decision> => {
      const input = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
      // The sandbox's own request to let a command reach a host. Its deny
      // list already refuses every domain; this answer is the second lock.
      if (toolName === 'SandboxNetworkAccess') return { ok: false, reason: 'bot commands have no network access' };
      // The repository's git reads: their handler validates every argument.
      if (root && isBotRepoGitTool(toolName)) {
        const why = await noteCoveredFolders(root, { botId, now: () => bot.connected?.() ?? [], records: files?.records ?? getBotFileRecords(bot.wmuxDir), repo: root });
        return why ? { ok: false, reason: why } : { ok: true, input };
      }
      if (!granted.includes(toolName)) return { ok: false, reason: `${toolName} is not a tool this bot holds` };
      if (exec && BOT_EXEC_TOOLS.includes(toolName)) {
        let d: BotExecDecision;
        try {
          d = evaluateBotExecTool(toolName, input, execCtx);
          if (toolName === 'Bash') d = await reviewUnlistedCommand(d, input, reviewGate);
          // The review took a while: the conversation may be marked by now.
          if (d.ok && d.layer === 'reviewer' && !execCtx.attended()) d = { ok: false, layer: 'attended', reason: 'the conversation took in outside text or a signed-in task\'s data while the command was reviewed', command: d.command };
          d = files ? await settleBotCommand(d, input.command, files) : { ok: false, layer: 'input', reason: 'there is no work folder to run it in' };
          // The owner may switch the bot off while the reviewer decides.
          if (d.ok && !execEnabled()) d = botExecSwitchedOff(d.command);
          // The sandbox closes the folders it was started with.
          if (d.ok && (bot.closedToCommands?.() ?? []).some((f) => !this._turnClosed.has(f))) d = { ok: false, layer: 'path', reason: 'a folder was connected; commands again in the next turn', command: d.command };
          if (d.ok && files) d = { ...d, input: { ...d.input, command: commandInFolder(files.folder, String(d.input.command)) } };
        } catch {
          d = { ok: false, layer: 'input', reason: 'the command check failed' };
        }
        logBotExecDecision(botId, toolName, d);
        return d.ok ? { ok: true, input: d.input } : { ok: false, reason: d.reason };
      }
      // Started by new files: it reads their folder, and sees the names in the
      // bot's other connected ones, where they may belong.
      const only = BOT_REPO_READ_TOOLS.includes(toolName) ? filesTurn(botId) : null;
      // Also where the bot's repository is that folder, or lies in it.
      const inConnected = connectedCtx && BOT_REPO_READ_TOOLS.includes(toolName) ? connectedOf(toolName, input, only !== null) : null;
      if (only && (!inConnected || (toolName !== 'Glob' && inConnected.path !== only.folder))) return { ok: false, reason: `in this turn, which new files started, Read and Grep work only in ${only.folder ? JSON.stringify(only.folder) : 'their folder'}, and Glob only in connected folders` };
      if (connectedCtx && inConnected) return decideConnectedRead(toolName, input, inConnected, connectedCtx);
      if (!files) return (await noted(toolName, repoRead(toolName, input))) ?? { ok: false, reason: connected.length > 0 ? 'give the whole path of a file or folder in a connected folder' : `${toolName} is not available to bots` };
      if (toolName === 'Write' || toolName === 'Edit') {
        const d: BotFilesDecision = execEnabled() ? await decideBotFileTool(toolName, input, files) : { ok: false, reason: BOT_SWITCHED_OFF };
        logBotExecDecision(botId, toolName, d.ok ? { ok: true, layer: 'path', input: d.input } : { ok: false, layer: 'path', reason: d.reason });
        return d;
      }
      // A path in the work folder (or under the session's cwd, where claude
      // puts a relative one) is the work folder's; else the repository first.
      const given = toolName === 'Read' ? input.file_path : input.path;
      const inWork = typeof given === 'string' && path.isAbsolute(given) && isInFolder(files.folder, String(workPath(given, files)));
      const mapped = inWork ? String(workPath(given, files)) : '';
      // A relative path claude put under the session's cwd: with nothing by
      // that name in the work folder, nor an old file of the bot's there, the
      // repository's.
      const relative = inWork && mapped !== given && !fs.existsSync(mapped) && !fs.existsSync(String(given)) ? path.relative(files.folder, mapped) : null;
      const repo = inWork
        ? relative === null ? null : repoRead(toolName, { ...input, [toolName === 'Read' ? 'file_path' : 'path']: relative || '.' })
        : repoRead(toolName, input);
      if (repo?.ok || (repo && given === undefined)) return noted(toolName, repo);
      const own: BotFilesDecision = execEnabled() ? await decideBotFileTool(toolName, input, files) : { ok: false, reason: BOT_SWITCHED_OFF };
      return own.ok || !repo ? own : { ok: false, reason: `${repo.reason}; ${own.reason}` };
    };
    // One decision per call: the hook and canUseTool ask about the same one.
    const calls = new Map<string, Promise<Decision>>();
    const decide = async (toolName: string, raw: unknown, callId: string | undefined): Promise<Decision> => {
      const known = callId === undefined ? undefined : calls.get(callId);
      const call = known ?? first(toolName, raw);
      if (callId !== undefined && !known) calls.set(callId, call);
      const d = await call;
      // A decision may take a while (a review, a save): nothing starts late.
      if (d.ok && (files || connected.length > 0) && (this._disposed || this._stops !== stops)) {
        d.ended?.('failed');
        return { ok: false, reason: 'this turn is over' };
      }
      if (d.ok && (toolName === 'Grep' || toolName === 'Glob') && callId !== undefined) {
        const folder = connectedOf(toolName, raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {});
        if (folder) searches.set(callId, { folder, path: String(d.input.path), file: (d as ConnectedDecision).searchedFile === true });
      }
      return d;
    };
    /** A file tool ended, done or not: main looks at what it left. */
    const ended = async (callId: string | undefined, how: WriteEnd): Promise<void> => {
      const d = await (callId === undefined ? undefined : calls.get(callId)?.catch(() => undefined));
      if (d?.ok) d.ended?.(how);
    };
    const logDenied = (toolName: string, reason: string) => {
      if ((exec && BOT_EXEC_TOOLS.includes(toolName)) || (files && (toolName === 'Write' || toolName === 'Edit'))) return; // logged by the decision
      const what = BOT_REPO_READ_TOOLS.includes(toolName) ? 'bot repository read denied:' : 'bot tool denied:';
      console.warn(`[factory] ${what}`, JSON.stringify({ botId, tool: toolName, reason }));
    };
    const connectedRules = (f: ConnectedFolder): string[] => {
      const own = [root, files?.folder].filter((p): p is string => !!p);
      const out = botPlaces().filter((r) => within(f.path, r)).flatMap((r) => {
        try {
          return fs.readdirSync(r, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => path.join(r, e.name)).filter((p) => !own.some((o) => within(p, o)));
        } catch {
          return [];
        }
      });
      return connectedDenyRules(f.path, { shared: own.some((o) => within(f.path, o)), out });
    };
    options.tools = granted;
    options.disallowedTools = botDisallowedTools(options.tools as string[]);
    const readRoots = [...(root ? [root] : []), ...(files ? [files.folder] : [])];
    options.settings = { permissions: { deny: [...readRoots.flatMap((r) => botRepoReadDenyRules(r)), ...connected.flatMap((f) => connectedRules(f))] } };
    options.canUseTool = async (toolName: string, input: Record<string, unknown>, ...rest: unknown[]) => {
      try {
        const d = await decide(toolName, input, (rest[0] as { toolUseID?: string } | undefined)?.toolUseID);
        if (d.ok) return { behavior: 'allow' as const, updatedInput: d.input };
        logDenied(toolName, d.reason);
        return { behavior: 'deny' as const, message: `wmux: ${d.reason}` };
      } catch {
        return { behavior: 'deny' as const, message: 'wmux: the tool check failed' };
      }
    };
    const preToolUse = async (hookInput: { tool_name?: string; tool_input?: unknown; tool_use_id?: string }, toolUseId?: string) => {
      const toolName = hookInput.tool_name ?? '';
      // wmux MCP tools keep their own gates (allowedTools, the role surface).
      // Web search is decided by its own gate (applyWebTool).
      if (toolName.startsWith('mcp__wmux__') || (toolName === BOT_WEB_SEARCH_TOOL && this._webGate)) return {};
      let d: Decision;
      try {
        d = await decide(toolName, hookInput.tool_input, hookInput.tool_use_id ?? toolUseId);
      } catch {
        d = { ok: false, reason: 'the tool check failed' };
      }
      if (!d.ok) logDenied(toolName, d.reason);
      return {
        hookSpecificOutput: d.ok
          ? { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: d.input }
          : { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: `wmux: ${d.reason}` },
      };
    };
    const postToolUse = async (hookInput: { tool_name?: string; tool_input?: unknown; tool_response?: unknown; tool_use_id?: string }, toolUseId?: string) => {
      const toolName = hookInput.tool_name ?? '';
      try {
        await ended(hookInput.tool_use_id ?? toolUseId, 'done');
      } catch (err) {
        // The record is settled before the next turn; the result is checked all the same.
        console.warn('[factory] bot files: the end of a write could not be recorded', err instanceof Error ? err.message : '');
      }
      // wmux MCP results are redacted where main answers them (RpcRouter).
      if (toolName.startsWith('mcp__wmux__')) return {};
      // A stored bot secret never reaches the model in a tool's result: the
      // result goes on with each value replaced by its marker.
      const replaced = (out: unknown): Record<string, unknown> => (out === undefined ? {} : { hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput: out } });
      const redacted = (result: unknown = hookInput.tool_response): Record<string, unknown> => {
        try {
          // A read may be a window of a file (offset/limit): pieces of a
          // value at its edges, and lines inside one, are masked too.
          const out = redactStoredSecretsDeep(result, { edges: true });
          return out === hookInput.tool_response ? {} : replaced(out);
        } catch {
          return replaced(withheldToolOutput(toolName, 'it could not be checked for stored secrets.'));
        }
      };
      if (toolName !== 'Grep' && toolName !== 'Glob') return redacted();
      // A search in a connected folder: by its call, or, should claude name
      // none, by what it searched.
      const callId = hookInput.tool_use_id ?? toolUseId;
      const searched = (callId === undefined ? undefined : searches.get(callId)) ?? ((): { folder: ConnectedFolder; path: string; file: boolean } | undefined => {
        const folder = connectedOf(toolName, (hookInput.tool_input ?? {}) as Record<string, unknown>);
        return folder ? { folder, path: String((hookInput.tool_input as { path?: unknown }).path), file: false } : undefined;
      })();
      if (searched && connectedCtx) {
        const r = await checkConnectedSearch(hookInput.tool_response, searched.folder, { ...searched, names: toolName === 'Glob' }, connectedCtx).catch(() => ({ ok: false as const, why: 'it could not be checked' }));
        if (r.ok) return redacted(r.response);
        logDenied(toolName, r.why);
        return replaced(withheldToolOutput(toolName, `${r.why}.`));
      }
      // The session's deny rules keep the other places' names out of a Glob.
      if (toolName === 'Glob') return redacted();
      let withhold = true;
      try {
        withhold = readRoots.some((r) => grepOutputNamesProtected(hookInput.tool_response, r, fs.realpathSync.native(r)));
      } catch {
        /* fail closed */
      }
      if (!withhold) return redacted();
      logDenied('Grep', 'the result named a protected file');
      return replaced(withheldToolOutput('Grep', 'it included a protected file; search a narrower path or glob.'));
    };
    // An explicit timeout above the reviewer's own: a review in flight never
    // outlasts the hook. (Should claude ever give up on the hook, canUseTool
    // decides the call the same way, the review's answer included.)
    const postToolUseFailure = async (hookInput: { tool_use_id?: string }, toolUseId?: string) => {
      await ended(hookInput.tool_use_id ?? toolUseId, 'failed');
      return {};
    };
    options.hooks = {
      PreToolUse: [{ hooks: [preToolUse], timeout: BOT_COMMAND_REVIEWER_LIMITS.HOOK_TIMEOUT_S }],
      // Past its time claude goes on with the original result: well above what
      // the check of a search takes (GREP_CHECK_MS).
      PostToolUse: [{ hooks: [postToolUse], timeout: 120 }],
      PostToolUseFailure: [{ hooks: [postToolUseFailure] }],
    };
  }

  /** Bot mode with commands: the OS sandbox (factory/botExecSandbox.ts).
   *  A variable the sandbox cannot unset by name is not passed to claude. */
  private applySandbox(options: Record<string, unknown>): void {
    const bot = this.bot;
    if (!bot) return;
    const env = (options.env ?? {}) as Record<string, string | undefined>;
    for (const name of Object.keys(env)) if (!UNSETTABLE_ENV_NAME.test(name)) delete env[name];
    let accountConfigDirs: string[] = [];
    try {
      accountConfigDirs = bot.accountConfigDirs?.() ?? getAccountStore().listAccounts().map((a) => a.configDir);
    } catch {
      accountConfigDirs = [];
    }
    this._turnClosed = new Set(bot.closedToCommands?.() ?? []);
    options.sandbox = botSandboxSettings({ botDir: this._turnFolder?.path ?? bot.cwd, hiddenDir: bot.cwd, closed: [...this._turnClosed], wmuxDir: bot.wmuxDir ?? getWmuxDir(), env, accountConfigDirs });
  }

  private appsNow(): readonly { id: string; name: string }[] {
    try {
      return this.bot?.apps?.() ?? [];
    } catch {
      return [];
    }
  }

  /** Bot mode: the owner's web switch is on. */
  private webOn(): boolean {
    try {
      return this.bot?.web?.() === true;
    } catch {
      return false;
    }
  }

  /** Bot mode, every session: the engine's web search where the owner
   *  switched it on, each call decided by factory/botWeb.ts. For a bot with
   *  neither a repository nor commands too. */
  private applyWebTool(options: Record<string, unknown>): void {
    const bot = this.bot;
    this._webGate?.close();
    this._webGate = null;
    const enabled = (): boolean => bot?.web?.() === true;
    if (!bot || !this.webOn()) return;
    const stops = this._stops;
    const gate = new BotWebGate(bot.binding.botId, { enabled, ended: () => this._disposed || this._stops !== stops, ...(bot.takeSearch ? { take: bot.takeSearch } : {}) });
    this._webGate = gate;
    options.tools = [...(options.tools as string[]), BOT_WEB_SEARCH_TOOL];
    options.disallowedTools = botDisallowedTools(options.tools as string[]);
    if (typeof options.systemPrompt === 'string') options.systemPrompt = `${options.systemPrompt}\n\n${BOT_WEB_PROMPT}`;
    const inner = options.canUseTool as (toolName: string, input: Record<string, unknown>, ...rest: unknown[]) => Promise<unknown>;
    options.canUseTool = async (toolName: string, input: Record<string, unknown>, ...rest: unknown[]) => {
      if (toolName !== BOT_WEB_SEARCH_TOOL) return inner(toolName, input, ...rest);
      const d = await gate.decide(input, (rest[0] as { toolUseID?: string } | undefined)?.toolUseID);
      return d.ok ? { behavior: 'allow' as const, updatedInput: d.input } : { behavior: 'deny' as const, message: `wmux: ${d.reason}` };
    };
    const search = async (hookInput: { tool_name?: string; tool_input?: unknown; tool_use_id?: string }, toolUseId?: string) => {
      if (hookInput.tool_name !== BOT_WEB_SEARCH_TOOL) return {};
      const d = await gate.decide(hookInput.tool_input, hookInput.tool_use_id ?? toolUseId);
      return {
        hookSpecificOutput: d.ok
          ? { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: d.input }
          : { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: `wmux: ${d.reason}` },
      };
    };
    const hooks = (options.hooks ?? {}) as { PreToolUse?: unknown[]; [k: string]: unknown };
    const answered = async (hookInput: { tool_name?: string; tool_response?: unknown }) => {
      if (hookInput.tool_name === BOT_WEB_SEARCH_TOOL && !this._disposed && this._stops === stops) noteSearchResults(bot.binding.botId, hookInput.tool_response);
      return {};
    };
    options.hooks = { ...hooks, PreToolUse: [...(hooks.PreToolUse ?? []), { hooks: [search] }], PostToolUse: [...((hooks.PostToolUse as unknown[] | undefined) ?? []), { hooks: [answered] }] };
  }

  /** Bot mode, every session: in a wake not known clean (wakeTaint.ts), every
   *  built-in tool outside GUEST_SAFE_BUILTIN_TOOLS is refused, judged on
   *  each call, before the tool's own checks (a PreToolUse hook ahead of the
   *  others, and canUseTool). The wmux MCP tools keep their own gate
   *  (RpcRouter's GUEST_SAFE_RPC). */
  private applyGuestToolGate(options: Record<string, unknown>): void {
    const botId = this.bot?.binding.botId ?? '';
    // Why a built-in tool is refused now, or null. A wmux tool is decided by
    // RpcRouter (GUEST_SAFE_RPC, LOOK_SAFE_RPC) on every call.
    const refusal = (toolName: string): string | null => {
      if (toolName.startsWith('mcp__wmux__')) return null;
      if (!GUEST_SAFE_BUILTIN_TOOLS.has(toolName) && guestGateProvenance(botId) !== false) return `wmux: ${GUEST_TURN_SURFACE_REFUSAL}`;
      // A look around: reads in its repository only, and its git server.
      if (lookGate(botId) && !LOOK_SAFE_BUILTIN_TOOLS.has(toolName) && !isBotRepoGitTool(toolName)) return `wmux: ${LOOK_TURN_SURFACE_REFUSAL}`;
      // Started by new files: reads in connected folders only (first(), below).
      if (!LOOK_SAFE_BUILTIN_TOOLS.has(toolName) && filesTurn(botId)) return `wmux: ${FILES_TURN_SURFACE_REFUSAL}`;
      // Started by a changed page: the web search, which has a gate of its own.
      if (toolName !== BOT_WEB_SEARCH_TOOL && pageTurn(botId)) return `wmux: ${PAGE_TURN_SURFACE_REFUSAL}`;
      return null;
    };
    const inner = options.canUseTool as ((toolName: string, input: Record<string, unknown>, ...rest: unknown[]) => Promise<unknown>) | undefined;
    options.canUseTool = async (toolName: string, input: Record<string, unknown>, ...rest: unknown[]) => {
      const why = refusal(toolName);
      if (why) return { behavior: 'deny' as const, message: why };
      return inner ? inner(toolName, input, ...rest) : { behavior: 'deny' as const, message: 'bots act only through their wmux tools' };
    };
    const gate = async (hookInput: { tool_name?: string }) => {
      const why = refusal(hookInput.tool_name ?? '');
      return why ? { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: why } } : {};
    };
    const hooks = (options.hooks ?? {}) as { PreToolUse?: unknown[]; [k: string]: unknown };
    options.hooks = { ...hooks, PreToolUse: [{ hooks: [gate] }, ...(hooks.PreToolUse ?? [])] };
  }

  /** Bot mode: remove a hand-off file the MCP child did not consume. */
  private disposeHandoff(): void {
    this._handoff?.dispose();
    this._handoff = null;
  }

  /** Prepend the one-shot context (durable memory + fleet snapshot) to the
   *  first turn's prompt only. Memory load failures are swallowed — a broken
   *  memory store must never break a live turn (M1a is read-only anyway). */
  private composePrompt(text: string): string {
    if (this._contextInjected) return text;
    this._contextInjected = true;
    const parts: string[] = [];
    let memory = '';
    try {
      memory = this.loadMemory();
    } catch {
      /* memory is best-effort context, never a turn blocker */
    }
    if (memory) parts.push(memory);
    if (this._fleetContext) parts.push(this._fleetContext);
    if (parts.length === 0) return text;
    return `${parts.join('\n\n---\n\n')}\n\n---\n\n${text}`;
  }

  async *send(text: string, sendOpts?: BrainSendOptions): AsyncIterable<BrainEvent> {
    if (this._disposed) {
      yield { type: 'error', message: 'commander session disposed' };
      return;
    }
    const stops = this._stops;
    let queryFn: SdkQueryFn;
    try {
      queryFn = this.queryFn ?? (await loadSdkQueryFn());
    } catch (err) {
      yield { type: 'error', message: err instanceof Error ? err.message : String(err) };
      return;
    }
    // Composed ONCE — a resume-fallback retry re-sends the same prompt (the
    // fleet-context injection must not double up).
    const prompt = this.composePrompt(text);

    // A bot signs in as the owner chose for bots, read now so a change in
    // Settings applies from this turn; an API key that is not usable here
    // ends the turn before anything spawns (never the subscription instead).
    if (this.bot) {
      try {
        this._turnAuth = this.bot.auth?.() ?? { mode: 'subscription' };
      } catch (err) {
        this._turnAuth = { mode: 'refused', message: err instanceof Error ? err.message : String(err) };
      }
      if (this._turnAuth.mode === 'refused') {
        yield { type: 'error', message: this._turnAuth.message };
        return;
      }
      this._turnConfigDir = null;
      if (this._turnAuth.mode === 'apiKey') {
        try {
          this._turnConfigDir = ensureBotApiKeyConfigDir(this.bot.wmuxDir ?? getWmuxDir());
        } catch (err) {
          yield { type: 'error', message: `the bots' Claude config folder could not be created: ${err instanceof Error ? err.message : String(err)}` };
          return;
        }
      }
      // Commands only where the OS sandbox runs and the owner has not
      // switched them off for this bot; a failed check is no commands.
      this._turnExec = false;
      this._turnFolder = null;
      this._turnConnected = [];
      try {
        const botId = this.bot.binding.botId;
        // A guest's wake and a look around get no work folder at all.
        if (this.bot.folder && botCommandsEnabled(botId) && !lookGate(botId) && guestGateProvenance(botId) === false) {
          const f = this.bot.folder();
          if (f.ok) {
            this._turnFolder = { path: f.path, again: f.made === 'again' };
            this._turnConnected = this.bot.connected?.() ?? [];
          } else {
            console.warn('[factory] bot work folder:', JSON.stringify({ botId, reason: f.reason }));
            sayRoutineRefusal(botId, f.reason);
          }
        } else if (botCommandsEnabled(botId) && lookGate(botId) && guestGateProvenance(botId) === false) {
          // A look around reads them, and nothing of the work folder.
          this._turnConnected = this.bot.connected?.() ?? [];
        }
      } catch {
        this._turnFolder = null;
        this._turnConnected = [];
      }
      try {
        const support = this.bot.exec ? await this.bot.exec() : null;
        // A look around registers no commands at all.
        this._turnExec = support?.ok === true && this._turnFolder !== null && botCommandsEnabled(this.bot.binding.botId) && !lookGate(this.bot.binding.botId);
        this._turnExecVersion = support?.ok ? support.version : '';
      } catch {
        this._turnExec = false;
      }
      if (this._disposed || this._stops !== stops) return;
      // A conversation begun on the other sign-in lives in the other config
      // folder: start a new one rather than resume what claude cannot find.
      // (A saved one of unknown sign-in is tried, and falls back to a fresh
      // one the same way any dead saved id does.)
      if (this._sessionId && this._conversationAuthMode !== undefined && this._conversationAuthMode !== this._turnAuth.mode) {
        this._sessionId = null;
        this._resumeUnvalidated = false;
        this._conversationAccountId = undefined;
      }
    }

    // At most two attempts: the first may run against a DISK-SEEDED session id
    // (P3a) that the claude side no longer knows (transcript GC'd, moved
    // machine, corrupt store). When that turn dies before producing ANY event,
    // drop the dead id and retry once fresh instead of surfacing an opaque
    // error for every send.
    // A bot whose claude does not start with the sandbox on (it refuses to,
    // `failIfUnavailable`) runs the turn once more without the command
    // tools; that retry does not count as an attempt.
    let execFellBack = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      const resumingUnvalidated = this._resumeUnvalidated && !!this._sessionId;
      const state = createNormalizeState();
      state.sessionId = this._sessionId;
      const end = new AbortController();
      let handle: SdkQueryHandle;
      let input: OpenInput | null = null;
      const resumedAt = this._sessionId ? this._resumeAt : null;
      // Snapshot the launch account into a TURN-LOCAL const right after
      // buildOptions()/buildEnv() set it (GLM review): _launchAccountId is an
      // instance field, and although the session manager serializes turns,
      // binding the value to this turn's closure means even a hypothetical
      // overlapping send() can't reattribute this turn's limit events.
      let turnLaunchAccountId: string | null = null;
      // The account for this turn. A new conversation may move to another
      // account under "Switch accounts by quota"; a resumed one stays where
      // its transcript is. Out of quota → a clear error instead of a spawn
      // that dies on a quota error. A profile with its own auth token does not
      // sign in with the account, so its quota is not checked. A bot on an
      // API key uses no account (its own config folder, buildEnv).
      const launch: BackgroundLaunch = this.bot && this._turnAuth.mode === 'apiKey' ? { kind: 'run', env: {}, accountId: null } : await resolveBackgroundLaunch(this._workspaceId, 'claude', {
        resuming: !!this._sessionId,
        conversationAccountId: this._conversationAccountId,
        checkQuota: !this.profile?.authToken,
        onMissing: (acc) => console.warn(
          `[account] orchestrator ws ${this._workspaceId}: bound account "${acc.name}" configDir missing ` +
          `(${acc.configDir}) — falling back to the default credential.`,
        ),
      });
      if (this._disposed || this._stops !== stops) return;
      if (launch.kind === 'hold') {
        yield { type: 'error', message: launch.message };
        return;
      }
      if (!this._sessionId) this._conversationAccountId = launch.accountId;
      if (this.bot && this._turnAuth.mode !== 'refused' && (!this._sessionId || this._conversationAuthMode === undefined)) this._conversationAuthMode = this._turnAuth.mode;
      try {
        const options = this.buildOptions(launch);
        if (resumedAt) options.resumeSessionAt = resumedAt;
        turnLaunchAccountId = this._launchAccountId;
        // Packaged builds must target the user's own claude install (the SDK's
        // default resolution needs its 240 MB platform package, which we do not
        // ship). Dev keeps the SDK default (platform package in node_modules)
        // unless the user install is present.
        if (options.pathToClaudeCodeExecutable === undefined) {
          const exe = resolveClaudeExecutable();
          if (exe) {
            options.pathToClaudeCodeExecutable = exe;
          } else if (app.isPackaged) {
            this.disposeHandoff();
            yield {
              type: 'error',
              message: claudeNotFoundMessage('commander'),
            };
            return;
          }
        }
        options.abortController = end;
        // Photos (bots): a fresh one-message iterable each attempt.
        const images = this.bot ? sendOpts?.images ?? [] : [];
        input = this.bot && sendOpts?.addable ? new OpenInput(userMessage(prompt, images)) : null;
        if (input) {
          options.spawnClaudeCodeProcess = input.startProcess;
          const hooks = (options.hooks ?? {}) as { PreToolUse?: unknown[]; [k: string]: unknown };
          options.hooks = { ...hooks, PreToolUse: [{ hooks: [input.gate] }, ...(hooks.PreToolUse ?? [])] };
        }
        const first = input ? input.messages() : images.length > 0 ? imagePrompt(prompt, images) : prompt;
        handle = withShadowedWarningOnce(() => queryFn({ prompt: first, options }));
      } catch (err) {
        this.disposeHandoff();
        if (resumingUnvalidated && attempt === 0) {
          this.dropSeededResume('spawn threw', err);
          continue;
        }
        yield { type: 'error', message: err instanceof Error ? err.message : String(err) };
        return;
      }
      this._active = handle;
      this._end = end;
      let opened = false;
      let calledTool = false;
      let retryAtEnd = false;
      let yielded = false;
      let retryFresh = false;
      let sawInit = false;
      let sawResult = false;
      let retryWithoutExec = false;
      // A dead saved session is retried fresh first: only a fresh start that
      // still fails before init is put down to the sandbox.
      // A stopped turn is no failed start: it is not run again, and neither
      // the saved conversation nor the sandbox is given up for it.
      const stopped = (): boolean => this._disposed || this._stops !== stops;
      // Stopped before its result: the next message goes on from what claude has
      // saved of it, or on a new conversation when that cannot be read. The stream
      // of one that was ended throws, and on Windows it just ends: both come here.
      const keepStopped = (): void => {
        if (!stopped() || !sawInit || !state.sessionId || state.sessionId === this._sessionId) return;
        this._sessionId = state.sessionId;
        this._resumeUnvalidated = true;
      };
      const execStartFailed = (): boolean => !stopped() && this._turnExec && !execFellBack && !sawInit && !yielded && !(resumingUnvalidated && attempt === 0);
      // A bot turn that cannot reach its wmux tools ends in an error, never
      // a silent success (botToolGuard.ts).
      const guard = this.bot ? new BotToolGuard(this.allowedTools) : null;
      let stopForTools = false;
      try {
        outer: for await (const msg of handle) {
          if ((msg as RawSdkMessage).type === 'system' && (msg as RawSdkMessage).subtype === 'init') sawInit = true;
          if (this.bot?.onAuthSeen && (msg as RawSdkMessage).type === 'system' && (msg as RawSdkMessage).subtype === 'init') {
            const source = (msg as RawSdkMessage).apiKeySource;
            if (typeof source === 'string') {
              try { this.bot.onAuthSeen(source); } catch { /* status only */ }
            }
          }
          const taken = input?.observe(msg) ?? null;
          if (taken) yield { type: 'input-taken', id: taken };
          const result = (msg as RawSdkMessage).type === 'result';
          if (result) sawResult = true;
          // Before anything of the result is told: see openInput.ts.
          if (input && result) await input.end();
          let events = normalizeSdkMessage(msg as RawSdkMessage, state);
          const noTools = guard?.observe(msg as RawSdkMessage) ?? null;
          if (noTools) {
            stopForTools = true;
            events = [...events, { type: 'error', message: noTools, botTools: 'missing' }];
          } else if (guard && events.some((e) => e.type === 'turn-end')) {
            const unreached = guard.verdict();
            if (unreached) events = events.map((e): BrainEvent => (e.type === 'turn-end' ? { type: 'error', message: unreached, botTools: 'unreached', ...(e.usage ? { usage: e.usage } : {}) } : e));
          }
          for (const ev of events) {
            // The saved session does not hold the message it was to be resumed
            // at (it was not saved in time): resume at its end instead.
            if (ev.type === 'error' && resumedAt && !yielded && /no message found with message\.uuid/i.test(ev.message)) {
              retryAtEnd = true;
              break outer;
            }
            if (ev.type === 'error' && execStartFailed() && !noTools) {
              retryWithoutExec = true;
              break outer;
            }
            // A turn that errors before ANYTHING reached the renderer, on the
            // first attempt against an unvalidated disk id → treat the id as
            // dead and swallow the error in favor of a fresh retry.
            // (Not the tool guard's error: that one is about the MCP server.)
            if (ev.type === 'error' && !stopped() && resumingUnvalidated && attempt === 0 && !yielded && !noTools) {
              retryFresh = true;
              break outer;
            }
            if (ev.type === 'turn-end' && ev.sessionId) this._sessionId = ev.sessionId;
            // M3 §1a: stamp the limit event with the account THIS turn's session
            // launched on (captured immutably in buildEnv), + its display name via
            // an existence gate (a since-removed account keeps its id for forensics
            // but gets no name). Done here in the adapter (main-side, has the store)
            // so the renderer never resolves accounts (trust boundary).
            if (ev.type === 'limit') {
              if (this._launchAccountId) {
                ev.accountId = this._launchAccountId;
                const acc = getAccountStore().getAccount(this._launchAccountId);
                if (acc) ev.accountName = acc.name;
              }
              logFirstLimitShape(ev);
            }
            // A `limit` event is ambient subscription status (SDK rate_limit_event)
            // that can fire regardless of whether the SEEDED resume id was valid —
            // it is neither user content we'd lose on a fresh retry nor proof the
            // resume worked. Keep it transparent to the resume-validation
            // bookkeeping so a dead-id turn that happens to emit a limit first
            // still falls back to a fresh session (below).
            if (ev.type !== 'limit') {
              yielded = true;
              // Any REAL content out of a resumed turn proves the id (codex P2:
              // validating only on turn-end let a mid-stream failure after
              // content leave the flag set, and a LATER pre-content error would
              // then wrongly drop a proven-valid conversation). The error case
              // never reaches here on the unvalidated first attempt (retry
              // branch above), and a later attempt's error doesn't validate —
              // by then the flag only clears through this same content path.
              if (ev.type !== 'error') {
                this._resumeUnvalidated = false;
                this._resumeAt = null;
              }
            }
            yield ev;
          }
          if (stopForTools || (input && result)) break;
          // Once the conversation is surely the one the turn keeps: a retry
          // on a new one would lose a message written into this. And once it
          // has a message of its own, to resume at when one comes too late, and
          // has called a tool: a turn of words alone ends with them.
          if (events.some((e) => e.type === 'tool-start')) calledTool = true;
          if (input?.ready && input.begun && calledTool && !opened && (yielded || (!resumingUnvalidated && !resumedAt))) {
            opened = true;
            this._input = input;
            yield { type: 'input-open' };
          }
        }
        // Some SDK error paths end the stream without a `result` frame; make
        // sure the session id captured mid-stream survives for resume.
        // (A refused resume point may name a session claude never made.)
        if (!sawResult) keepStopped();
        if (!retryFresh && !retryAtEnd && state.sessionId) this._sessionId = state.sessionId;
      } catch (err) {
        if (execStartFailed()) {
          retryWithoutExec = true;
        } else if (!stopped() && resumingUnvalidated && attempt === 0 && !yielded) {
          retryFresh = true;
          this.dropSeededResume('stream threw', err);
        } else {
          keepStopped();
          yield { type: 'error', message: err instanceof Error ? err.message : String(err) };
        }
      } finally {
        if (this._active === handle) this._active = null;
        if (this._end === end) this._end = null;
        if (input) {
          if (this._input === input) this._input = null;
          await input.end();
          this._resumeAt = input.resumeAt() ?? this._resumeAt;
        }
        this._webGate?.close();
        this.disposeHandoff();
      }
      if (stopForTools && handle.interrupt) {
        try {
          void Promise.resolve(handle.interrupt()).catch(() => undefined);
        } catch {
          /* already ending */
        }
      }
      if (retryWithoutExec) {
        if (handle.interrupt) {
          try {
            void Promise.resolve(handle.interrupt()).catch(() => undefined);
          } catch {
            /* already dead */
          }
        }
        console.warn('[factory] claude did not start with the command sandbox; this bot runs without commands', JSON.stringify({ botId: this.bot?.binding.botId ?? '', version: this._turnExecVersion }));
        try {
          this.bot?.onExecFailed?.(this._turnExecVersion);
        } catch {
          /* status only */
        }
        this._turnExec = false;
        execFellBack = true;
        attempt--;
        continue;
      }
      if (retryAtEnd) {
        this._resumeAt = null;
        attempt--;
        continue;
      }
      if (!retryFresh) return;
      // Best-effort teardown of the dead attempt's subprocess before retrying.
      if (handle.interrupt) {
        try {
          void Promise.resolve(handle.interrupt()).catch(() => {
            /* already dead */
          });
        } catch {
          /* already dead */
        }
      }
      this.dropSeededResume('turn errored before first event');
    }
  }

  /** Forget a disk-seeded session id that turned out to be dead (P3a fallback). */
  private dropSeededResume(reason: string, err?: unknown): void {
    if (!this._sessionId) return;
    // eslint-disable-next-line no-console
    console.warn(
      `[deck] persisted commander session ${this._sessionId} did not resume (${reason}) — starting fresh`,
      err ?? '',
    );
    this._sessionId = null;
    this._resumeUnvalidated = false;
    this._resumeAt = null;
  }

  interrupt(): void {
    this._stops++;
    const h = this._active;
    const end = this._end;
    // The interrupt is only a request, and one that hangs does not read it.
    // Nothing to end when the turn is over by then.
    if (end) setTimeout(() => end.abort(), STOP_GRACE_MS).unref();
    if (h?.interrupt) {
      try {
        // interrupt() may reject asynchronously (e.g. subprocess already
        // exited) — an unobserved rejection would crash the main process.
        void Promise.resolve(h.interrupt()).catch(() => {
          /* best-effort — the turn may already be tearing down */
        });
      } catch {
        /* best-effort — the turn may already be tearing down */
      }
    }
  }

  dispose(): void {
    this._disposed = true;
    this.interrupt();
    this._input?.kill();
    this._active = null;
    this._end = null;
    this.disposeHandoff();
    // A dead brain's token must not be replayable by a later process.
    revokeCommanderToken(this._commanderToken);
  }
}
