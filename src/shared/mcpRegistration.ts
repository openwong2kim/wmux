// Shared MCP registration orchestration (fs + configIO), used by BOTH the
// main-process McpRegistrar and the standalone `wmux mcp` CLI so the two
// registration paths stay byte-identical. Pure Node fs — no Electron — so it
// imports cleanly into the CLI bundle.
//
// Per-target rules (see mcpTargets.ts / McpRegistrar.ts header):
//   - uninstalled agent (config absent + !createIfMissing) → skipped, never created
//   - malformed config → left untouched (never clobbered)
//   - foreign entry (a `wmux` key that is neither `node <script>` nor
//     `<dir>/wmux-native mcp-shim`) → left untouched
//   - TOML writes are surgical (configIO) so comments / order / quoted keys survive
//   - all writes atomic (tmp + rename)

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import {
  MCP_TARGETS,
  WMUX_SERVER_KEY,
  WMUX_SERVER_KEYS,
  getMcpTarget,
  type McpTarget,
  type McpConfigFormat,
} from './mcpTargets';
import { CORE_MODE_ARG } from './coreSurface';
import { COMMANDER_MODE_ARG } from './commanderSurface';
import {
  parseConfig,
  getMcpServerEntry,
  getMcpServerScript,
  isWmuxOwnedEntry,
  upsertMcpServer,
  wmuxEntryArgs,
  launcherCommand,
  entryProfileFlags,
  removeMcpServers,
  nativeLauncherOf,
  type WmuxLauncher,
  type WmuxLauncherInput,
  isWmuxOwnedNotify,
  codexNotifyNativeBinary,
  upsertNotifyToml,
  removeNotifyToml,
  codexVersionSupportsHooks,
  codexHookRunsNative,
  findCodexHooksBlock,
  removeCodexHooksToml,
  upsertCodexHooksToml,
  CODEX_HOOK_EVENTS,
  type WmuxMcpEntryProfile,
  type McpServerEntry,
} from './configIO';
import { getWmuxHomeDir } from './constants';
import { withClaudeConfigLock } from './claudeConfigLock';
import { writeFileAtomic } from '../main/surfaces/safeWrite/atomicWrite';
import { ConfigChangedError, snapshotFile } from '../main/surfaces/safeWrite/snapshot';

export { writeFileAtomic };

/** The surface a registered entry launches with, read back off its argv. Null
 *  when nothing is registered. `commander` can appear even though no host
 *  writer emits it — a hand-edited or externally-managed entry can carry it. */
export type RegisteredProfile = 'full' | 'core' | 'commander';

export interface ServerRegState {
  registered: boolean;
  path: string | null;
  profile: RegisteredProfile | null;
}

export interface TargetRegStatus {
  id: string;
  displayName: string;
  format: McpConfigFormat;
  configPath: string;
  configExists: boolean;
  configModified: Date | null;
  verified: boolean;
  wmux: ServerRegState;
}

/** Write an edited config, refusing when the file no longer holds the text the
 *  edit was computed from: writing anyway would drop what another process just
 *  saved. `readText` is null for a file that did not exist. */
function replaceConfig(configPath: string, readText: string | null, newText: string): void {
  const current = snapshotFile(configPath).text;
  if (current !== readText) {
    const reason = readText === null ? 'appeared' : current === null ? 'vanished' : 'modified';
    throw new ConfigChangedError(configPath, reason);
  }
  writeFileAtomic(configPath, newText);
}

/** Claude Code saves `~/.claude.json` under a lock of its own, so wmux's edit of
 *  that one file takes the same lock. A held lock throws, which callers already
 *  report per target as a failed write; the next registration tries again. */
function withConfigLock<T>(target: McpTarget, configPath: string, edit: () => T): T {
  return target.savesUnderLock ? withClaudeConfigLock(configPath, edit) : edit();
}

/** Pure read of one target's registration state. Never creates / throws. */
export function readTargetStatus(target: McpTarget, home: string): TargetRegStatus {
  const configPath = target.configPath(home);
  let configExists = false;
  let configModified: Date | null = null;
  try {
    const stat = fs.statSync(configPath);
    configExists = stat.isFile();
    configModified = configExists ? stat.mtime : null;
  } catch {
    configExists = false;
  }

  let wmuxPath: string | null = null;
  let wmuxProfile: RegisteredProfile | null = null;
  if (configExists) {
    try {
      const parsed = parseConfig(fs.readFileSync(configPath, 'utf8'), target.format);
      wmuxPath = getMcpServerScript(parsed, target.format, WMUX_SERVER_KEY);
      if (wmuxPath !== null) {
        wmuxProfile = profileOf(getMcpServerEntry(parsed, target.format, WMUX_SERVER_KEY));
      }
    } catch {
      // corrupted → not registered
    }
  }

  return {
    id: target.id,
    displayName: target.displayName,
    format: target.format,
    configPath,
    configExists,
    configModified,
    verified: target.verified,
    wmux: { registered: wmuxPath !== null, path: wmuxPath, profile: wmuxProfile },
  };
}

/** Name the surface an entry's argv selects. `commander` wins over `core` the
 *  same way the server itself resolves a contradictory launch (see
 *  src/mcp/index.ts): the security role beats the optimization flag. An entry
 *  with no profile flag is `full`. */
export function profileOf(entry: McpServerEntry | null): RegisteredProfile {
  const flags = entryProfileFlags(entry);
  if (flags.includes(COMMANDER_MODE_ARG)) return 'commander';
  if (flags.includes(CORE_MODE_ARG)) return 'core';
  return 'full';
}

export function readAllTargetStatuses(home: string): TargetRegStatus[] {
  return MCP_TARGETS.map((t) => readTargetStatus(t, home));
}

/** The config.toml a codex launch reads: CODEX_HOME (the launch env first,
 *  then this process's), else <home>/.codex. */
export function codexConfigPath(
  env?: Record<string, string | undefined>,
  home: string = os.homedir(),
): string {
  const codexHome = env?.CODEX_HOME || process.env.CODEX_HOME || path.join(home, '.codex');
  return path.join(codexHome, 'config.toml');
}

/** True when the codex config at `configPath` holds a `[mcp_servers.wmux]`
 *  table with a command. codex refuses to start on a `-c mcp_servers.wmux.*`
 *  override (args or enabled) without one: "invalid transport in
 *  `mcp_servers.wmux`" (codex-cli 0.158). Missing / unreadable / malformed →
 *  false. Any owner's entry counts: the override only needs the transport. */
export function codexHasWmuxServer(configPath: string): boolean {
  try {
    const parsed = parseConfig(fs.readFileSync(configPath, 'utf8'), 'toml');
    return getMcpServerEntry(parsed, 'toml', WMUX_SERVER_KEY)?.command != null;
  } catch {
    return false;
  }
}

/**
 * The launcher the codex config at `configPath` runs for `wmux`: the native
 * launcher when its entry is one, else node with `nodeEntry`. A
 * `-c mcp_servers.wmux.args=…` override replaces the args and keeps the
 * configured command, so every tool-level override is written for this.
 */
export function codexWmuxLauncher(configPath: string, nodeEntry: string): WmuxLauncher {
  try {
    const parsed = parseConfig(fs.readFileSync(configPath, 'utf8'), 'toml');
    const binary = nativeLauncherOf(getMcpServerEntry(parsed, 'toml', WMUX_SERVER_KEY));
    if (binary) return { kind: 'native', binary };
  } catch { /* missing or unreadable: the node entry */ }
  return { kind: 'node', script: nodeEntry };
}

/** True when the codex config at `configPath` defines a `wmux` server of any
 *  transport (a `command` or a `url`), so a `-c mcp_servers.wmux.*` override
 *  has a server to apply to. Missing / unreadable / malformed → false. */
export function codexDefinesWmuxServer(configPath: string): boolean {
  try {
    const parsed = parseConfig(fs.readFileSync(configPath, 'utf8'), 'toml') as { mcp_servers?: { wmux?: { command?: unknown; url?: unknown } } };
    const wmux = parsed.mcp_servers?.wmux;
    return !!wmux && (typeof wmux.command === 'string' || typeof wmux.url === 'string');
  } catch {
    return false;
  }
}

/** The MCP server names the codex config at `configPath` defines (its
 *  `[mcp_servers.<name>]` tables). A missing file → []; unreadable or
 *  malformed → null (the caller cannot tell which servers would load). */
export function codexMcpServerNames(configPath: string): string[] | null {
  let text: string;
  try {
    text = fs.readFileSync(configPath, 'utf8');
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? [] : null;
  }
  try {
    const servers = (parseConfig(text, 'toml') as { mcp_servers?: unknown }).mcp_servers;
    if (servers === undefined) return [];
    if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return null;
    return Object.keys(servers);
  } catch {
    return null;
  }
}

/** The tools the codex config at `configPath` approves on its `wmux` server
 *  (`[mcp_servers.wmux.tools.<name>] approval_mode = "approve"`). Missing /
 *  unreadable / malformed → []. */
export function codexWmuxApprovedTools(configPath: string): string[] {
  try {
    const parsed = parseConfig(fs.readFileSync(configPath, 'utf8'), 'toml') as { mcp_servers?: { wmux?: { tools?: unknown } } };
    const tools = parsed.mcp_servers?.wmux?.tools;
    if (!tools || typeof tools !== 'object') return [];
    return Object.entries(tools as Record<string, unknown>)
      .filter(([, v]) => !!v && typeof v === 'object' && (v as { approval_mode?: unknown }).approval_mode === 'approve')
      .map(([name]) => name);
  } catch {
    return [];
  }
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

export interface RegisterTargetResult {
  configPath: string;
  /** 'absent' = uninstalled (skipped, not created); 'malformed' = corrupt (untouched). */
  skipped: 'absent' | 'malformed' | null;
  /** keys written/updated this call. */
  wrote: string[];
  /** keys left untouched because a foreign (not wmux-owned) entry occupies them. */
  foreign: string[];
  /** The surface the wmux entry carries AFTER this call — what the caller
   *  asked for, or what was preserved. Null when nothing was registered
   *  (skipped / foreign), so "no entry" is distinguishable from "full". */
  profile: RegisteredProfile | null;
}

/**
 * Ensure the `wmux` MCP server runs `launcher` (a node script, or the native
 * launcher) in one target's config.
 * `ownedKeys` (optional) tracks keys written this session so a key wmux already
 * owns is updated even if its on-disk shape looks foreign-adjacent.
 *
 * `profile` (optional) is an explicit surface choice — `wmux mcp register
 * --profile core|full`. Automatic callers (McpRegistrar on boot, lifecycle
 * refresh) pass nothing, which preserves the profile already on disk.
 */
export function registerTarget(
  target: McpTarget,
  home: string,
  launcher: WmuxLauncherInput,
  ownedKeys?: Set<string>,
  profile?: WmuxMcpEntryProfile,
): RegisterTargetResult {
  return withConfigLock(target, target.configPath(home), () =>
    registerTargetUnlocked(target, home, launcher, ownedKeys, profile));
}

function registerTargetUnlocked(
  target: McpTarget,
  home: string,
  launcher: WmuxLauncherInput,
  ownedKeys?: Set<string>,
  profile?: WmuxMcpEntryProfile,
): RegisterTargetResult {
  const configPath = target.configPath(home);
  const exists = fs.existsSync(configPath);
  if (!exists && !target.createIfMissing) {
    return { configPath, skipped: 'absent', wrote: [], foreign: [], profile: null };
  }

  let text = '';
  if (exists) {
    try {
      text = fs.readFileSync(configPath, 'utf8');
    } catch {
      return { configPath, skipped: 'malformed', wrote: [], foreign: [], profile: null };
    }
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = parseConfig(text, target.format);
  } catch {
    return { configPath, skipped: 'malformed', wrote: [], foreign: [], profile: null };
  }

  let newText = text;
  const wrote: string[] = [];
  const foreign: string[] = [];
  // The surface the entry ends up on. Stays null for a foreign key so callers
  // can tell "we left someone else's entry alone" from "it is on full".
  let resultProfile: RegisteredProfile | null = null;
  // Build + validate the new text. Parse/edit failures mean the config is in a
  // shape we can't safely edit → 'malformed' (graceful skip, never clobber).
  // The actual WRITE is intentionally OUTSIDE this catch so a permission/rename
  // failure propagates to the caller (McpRegistrar surfaces the macOS hint; the
  // CLI exits non-zero) instead of being misreported as "malformed".
  try {
    const existing = getMcpServerEntry(parsed, target.format, WMUX_SERVER_KEY);
    let skip = false;
    if (existing && !ownedKeys?.has(WMUX_SERVER_KEY)) {
      if (!isWmuxOwnedEntry(existing)) {
        foreign.push(WMUX_SERVER_KEY); // foreign hand-authored entry — never modify
        skip = true;
      } else if (
        // Compare the WHOLE args array, not just args[0]. The profile flags
        // live in args too, so a script-path match alone would call an entry
        // "up to date" while an explicit `--profile core|full` sat unapplied.
        // With no explicit profile the desired args preserve the on-disk ones,
        // so this still short-circuits every unchanged boot re-registration.
        existing.command === launcherCommand(launcher)
        && arraysEqual(existing.args, wmuxEntryArgs(launcher, profile, existing))
      ) {
        ownedKeys?.add(WMUX_SERVER_KEY); // already up to date
        skip = true;
        resultProfile = profileOf(existing);
      }
      // else: ours but stale path / different profile → update below
    }
    if (!skip) {
      // upsert validates its INPUT and OUTPUT, so an inline-table entry the
      // line-based editor can't target (which would duplicate) throws here.
      newText = upsertMcpServer(newText, target.format, WMUX_SERVER_KEY, launcher, profile);
      wrote.push(WMUX_SERVER_KEY);
      ownedKeys?.add(WMUX_SERVER_KEY);
      resultProfile = profileOf({
        command: launcherCommand(launcher),
        args: wmuxEntryArgs(launcher, profile, existing),
      });
    }

    // Legacy cleanup only applies to Claude's JSON (old wmux-playwright keys
    // plus the removed wmux-a2a server, in case a historical stray exists).
    if (target.id === 'claude') {
      newText = removeMcpServers(newText, 'json', ['wmux-playwright', 'wmux-devtools', 'wmux-a2a']);
    }
  } catch {
    return { configPath, skipped: 'malformed', wrote: [], foreign, profile: null };
  }

  if (newText !== text) replaceConfig(configPath, exists ? text : null, newText); // write errors propagate
  return { configPath, skipped: null, wrote, foreign, profile: resultProfile };
}

export interface UnregisterTargetResult {
  configPath: string;
  removed: string[];
  configExisted: boolean;
}

/** Remove the wmux-owned `wmux` key from one target's config. */
export function unregisterTarget(target: McpTarget, home: string): UnregisterTargetResult {
  return withConfigLock(target, target.configPath(home), () => unregisterTargetUnlocked(target, home));
}

function unregisterTargetUnlocked(target: McpTarget, home: string): UnregisterTargetResult {
  const configPath = target.configPath(home);
  if (!fs.existsSync(configPath)) return { configPath, removed: [], configExisted: false };

  let text: string;
  try {
    text = fs.readFileSync(configPath, 'utf8');
  } catch {
    return { configPath, removed: [], configExisted: true };
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = parseConfig(text, target.format);
  } catch {
    return { configPath, removed: [], configExisted: true };
  }

  const toRemove = WMUX_SERVER_KEYS.filter((k) =>
    isWmuxOwnedEntry(getMcpServerEntry(parsed, target.format, k)),
  );
  if (toRemove.length === 0) return { configPath, removed: [], configExisted: true };

  const newText = removeMcpServers(text, target.format, toRemove);
  // No textual change → nothing was actually removed. This happens when the
  // entry exists only in a form the line-based editor can't target (e.g. an
  // inline table `wmux = { ... }` under a `[mcp_servers]` parent). Report an
  // honest empty `removed` rather than claiming a removal that didn't happen.
  if (newText === text) return { configPath, removed: [], configExisted: true };
  // Output-validation guard: never write a config that no longer parses.
  let reparsed: Record<string, unknown>;
  try {
    reparsed = parseConfig(newText, target.format);
  } catch {
    return { configPath, removed: [], configExisted: true };
  }
  replaceConfig(configPath, text, newText);
  // Report only keys that are ACTUALLY gone — a mixed config (one removable
  // header-form key + one un-targetable inline key) must not claim the inline
  // one was removed.
  const removed = toRemove.filter((k) => getMcpServerEntry(reparsed, target.format, k) === null);
  return { configPath, removed, configExisted: true };
}

// ── Codex `notify` resume-capture registration ───────────────────────────────
//
// Registers wmux's Codex resume-capture bridge (integrations/codex/bin/
// wmux-codex-notify.mjs) as Codex's `notify` program so a turn-complete captures
// the resume binding. Rides the same TOML-safe / only-if-installed / idempotent
// discipline as the MCP registration, plus skip-if-foreign (eng review decision
// 1: never clobber a user's own notify — a single root slot, unlike namespaced
// mcp_servers). Main-process only for v1 (McpRegistrar); the `wmux mcp` CLI does
// not resolve the packaged notify path, and the capture only functions while the
// wmux daemon is up anyway — the next boot registers it.

export interface RegisterNotifyResult {
  configPath: string;
  /** 'absent' = Codex not installed; 'malformed' = unparseable; 'foreign' = a
   *  user notify occupies the slot (left untouched); null = ours/absent. */
  skipped: 'absent' | 'malformed' | 'foreign' | null;
  wrote: boolean;
}

const norm = (p: string): string => p.replace(/\\/g, '/');

/** What `wmux-native codex --self-test` prints: the SHA-256 (CRLF read as LF)
 *  of each bridge the binary was ported from. */
const CODEX_SELF_TEST = /^wmux-codex protocol 1 hooks ([0-9a-f]{64}) notify ([0-9a-f]{64}) thread ([0-9a-f]{64})$/;
export const CODEX_SELF_TEST_TIMEOUT_MS = 5000;

function lfSha256(file: string): string | null {
  try {
    const text = fs.readFileSync(file).toString('latin1').replace(/\r\n/g, '\n');
    return createHash('sha256').update(Buffer.from(text, 'latin1')).digest('hex');
  } catch {
    return null;
  }
}

/** Where self-test answers are kept, beside the binary: one per binary path,
 *  valid while the file keeps its size and mtime. A boot then judges a copy
 *  without running it. */
const SELF_TEST_CACHE = '.wmux-codex-native-selftest.json';

type SelfTestCache = Record<string, { size: number; mtimeMs: number; line: string }>;

function selfTestCachePath(binary: string): string {
  return path.join(path.dirname(binary), SELF_TEST_CACHE);
}

/** The cached self-test answer of the bytes now at `binary`, or null. */
export function cachedCodexSelfTest(binary: string): string | null {
  try {
    const st = fs.statSync(binary);
    const cache = JSON.parse(fs.readFileSync(selfTestCachePath(binary), 'utf8')) as SelfTestCache;
    const hit = cache[binary];
    return hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs && typeof hit.line === 'string' ? hit.line : null;
  } catch {
    return null;
  }
}

/** Remember what the bytes now at `binary` answered. Best effort. */
export function cacheCodexSelfTest(binary: string, line: string): void {
  try {
    const st = fs.statSync(binary);
    let cache: SelfTestCache = {};
    try { cache = JSON.parse(fs.readFileSync(selfTestCachePath(binary), 'utf8')) as SelfTestCache; } catch { /* first entry */ }
    cache[binary] = { size: st.size, mtimeMs: st.mtimeMs, line };
    writeFileAtomic(selfTestCachePath(binary), `${JSON.stringify(cache)}\n`);
  } catch { /* the next check runs the binary again */ }
}

export interface CodexNativePins {
  hooks: boolean;
  notify: boolean;
  reason: string | null;
  /** The self-test gave no answer in time, which proves nothing about the
   *  binary (an antivirus scan is slowest on a new file). */
  timedOut?: true;
}

/** Judge a self-test answer against the installed bridges: an entry passes
 *  when its bridge, and the thread module beside it, are the files the
 *  binary was ported from. */
export function codexPinsFromSelfTest(
  line: string,
  bridges: { hooks?: string; notify?: string; thread: string },
): CodexNativePins {
  const pins = CODEX_SELF_TEST.exec(line.trim());
  if (!pins) return { hooks: false, notify: false, reason: 'self-test answered something else' };
  const thread = lfSha256(bridges.thread) === pins[3];
  const hooks = thread && !!bridges.hooks && lfSha256(bridges.hooks) === pins[1];
  const notify = thread && !!bridges.notify && lfSha256(bridges.notify) === pins[2];
  return { hooks, notify, reason: hooks && notify ? null : 'ported from other bridges than the ones installed' };
}

/** Which Codex entries may run `binary`. Runs its self-test once (cached by
 *  the binary's size and mtime); anything else (it does not start, times
 *  out, prints something else) passes nothing, and `timedOut` tells a timeout
 *  from the rest. For the CLI: it blocks. */
export function checkCodexNativePins(
  binary: string,
  bridges: { hooks?: string; notify?: string; thread: string },
  timeoutMs = CODEX_SELF_TEST_TIMEOUT_MS,
): CodexNativePins {
  const none = (reason: string) => ({ hooks: false, notify: false, reason });
  if (!fs.existsSync(binary)) return none('not installed');
  let line = cachedCodexSelfTest(binary);
  if (line === null) {
    const run = spawnSync(binary, ['codex', '--self-test'], {
      encoding: 'utf8', timeout: timeoutMs, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    });
    if ((run.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT') return { ...none(`self-test gave no answer in ${timeoutMs} ms`), timedOut: true };
    if (run.error || run.status !== 0) return none(`self-test did not run (${run.error?.message ?? `exit ${run.status}`})`);
    line = run.stdout.trim();
    if (CODEX_SELF_TEST.test(line)) cacheCodexSelfTest(binary, line);
  }
  return codexPinsFromSelfTest(line, bridges);
}

/** checkCodexNativePins without running anything: from the cached answer
 *  alone, or undefined when none is cached. Safe on the app's main thread. */
function cachedCodexNativePins(
  binary: string,
  bridges: { hooks?: string; notify?: string; thread: string },
): CodexNativePins | undefined {
  const line = cachedCodexSelfTest(binary);
  return line === null ? undefined : codexPinsFromSelfTest(line, bridges);
}

const threadBeside = (script: string): string => path.join(path.dirname(script), 'wmux-codex-thread.mjs');

/**
 * Which program a wmux Codex entry should run. `native` is the native bridge
 * to name (it passed its pin check), null is node. Undefined means the caller
 * has not checked (the app's boot registration): the form in place stays,
 * unless it names a native binary that is gone, or one whose cached
 * self-test says it was not ported from the bridge the entry runs (the bridge
 * was refreshed, the binary was not). Such an entry goes back to node.
 * Nothing is run to decide: an uncached binary keeps its entry.
 */
function desiredRuntime(
  current: string | null,
  native: string | null | undefined,
  passes: (binary: string) => boolean | undefined,
): string | null {
  if (native !== undefined) return native;
  return current && (!fs.existsSync(current) || passes(current) === false) ? null : current;
}

/** The Codex entries' own copy (lifecycleIntegrations' codexNativeBasename),
 *  which no older wmux refreshes, unlike the shared `wmux-native`. */
const isCodexNativeCopy = (binary: string): boolean => /(?:^|[\\/])wmux-codex-native(?:\.exe)?$/i.test(binary);

const sameProgram = (a: string | null, b: string | null): boolean => norm(a ?? '') === norm(b ?? '');

/** Preserve any present root notify value we cannot prove is wmux-owned. */
function inspectNotifySlot(parsed: Record<string, unknown>): {
  present: boolean;
  validStringArray: boolean;
  notify: string[] | null;
} {
  if (!Object.prototype.hasOwnProperty.call(parsed, 'notify')) {
    return { present: false, validStringArray: true, notify: null };
  }
  const raw = parsed['notify'];
  if (!Array.isArray(raw) || !raw.every((value) => typeof value === 'string')) {
    return { present: true, validStringArray: false, notify: null };
  }
  // An explicit empty array names no program, so it is safe for wmux to claim.
  if (raw.length === 0) {
    return { present: false, validStringArray: true, notify: null };
  }
  return { present: true, validStringArray: true, notify: raw as string[] };
}

export function registerCodexNotify(home: string, notifyScript: string, native?: string | null): RegisterNotifyResult {
  const target = getMcpTarget('codex');
  if (!target) return { configPath: '', skipped: 'absent', wrote: false };
  const configPath = target.configPath(home);
  if (!fs.existsSync(configPath)) return { configPath, skipped: 'absent', wrote: false };

  let text: string;
  try {
    text = fs.readFileSync(configPath, 'utf8');
  } catch {
    return { configPath, skipped: 'malformed', wrote: false };
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = parseConfig(text, 'toml');
  } catch {
    return { configPath, skipped: 'malformed', wrote: false };
  }

  const slot = inspectNotifySlot(parsed);
  // A root notify slot that is non-array, contains non-string values, or names
  // another program is user-owned/unknown. Treat all of those as a conflict so
  // setup never rewrites a value it cannot prove belongs to wmux.
  if (slot.present && (!slot.validStringArray || !isWmuxOwnedNotify(slot.notify))) {
    return { configPath, skipped: 'foreign', wrote: false };
  }
  const notify = slot.notify;
  const current = codexNotifyNativeBinary(notify);
  const runtime = desiredRuntime(current, native,
    (binary) => cachedCodexNativePins(binary, { notify: notifyScript, thread: threadBeside(notifyScript) })?.notify);
  if (isWmuxOwnedNotify(notify) && norm(notify?.[1] ?? '') === norm(notifyScript) && sameProgram(current, runtime)) {
    return { configPath, skipped: null, wrote: false }; // already current — idempotent
  }

  let newText: string;
  try {
    newText = upsertNotifyToml(text, notifyScript, runtime);
  } catch {
    return { configPath, skipped: 'malformed', wrote: false };
  }
  if (newText !== text) replaceConfig(configPath, text, newText); // write errors propagate
  return { configPath, skipped: null, wrote: newText !== text };
}

/** Remove wmux's own notify entry from Codex config (foreign notify untouched). */
export function unregisterCodexNotify(home: string): { configPath: string; removed: boolean } {
  const target = getMcpTarget('codex');
  if (!target) return { configPath: '', removed: false };
  const configPath = target.configPath(home);
  if (!fs.existsSync(configPath)) return { configPath, removed: false };
  let text: string;
  try {
    text = fs.readFileSync(configPath, 'utf8');
  } catch {
    return { configPath, removed: false };
  }
  let newText: string;
  try {
    newText = removeNotifyToml(text);
  } catch {
    return { configPath, removed: false };
  }
  if (newText === text) return { configPath, removed: false };
  replaceConfig(configPath, text, newText);
  return { configPath, removed: true };
}

export interface CodexNotifyStatus {
  configPath: string;
  configExists: boolean;
  /** 'wmux' = our bridge is registered; 'foreign' = a user notify occupies the
   *  slot; 'malformed' = config could not be parsed and was left untouched;
   *  'none' = no notify. */
  state: 'wmux' | 'foreign' | 'malformed' | 'none';
  /** Our script path when state === 'wmux'. */
  path: string | null;
  /** The native bridge the entry runs the script with; null or absent for node. */
  native?: string | null;
}

/** Read-only snapshot of Codex notify registration. Never creates / throws. */
export function readCodexNotifyStatus(home: string): CodexNotifyStatus {
  const target = getMcpTarget('codex');
  const configPath = target ? target.configPath(home) : '';
  let configExists = false;
  try {
    configExists = fs.statSync(configPath).isFile();
  } catch {
    configExists = false;
  }
  if (!configExists) return { configPath, configExists, state: 'none', path: null, native: null };
  try {
    const parsed = parseConfig(fs.readFileSync(configPath, 'utf8'), 'toml');
    const slot = inspectNotifySlot(parsed);
    if (!slot.present) return { configPath, configExists, state: 'none', path: null, native: null };
    if (!slot.validStringArray || !isWmuxOwnedNotify(slot.notify)) {
      return { configPath, configExists, state: 'foreign', path: null, native: null };
    }
    return { configPath, configExists, state: 'wmux', path: slot.notify?.[1] ?? null, native: codexNotifyNativeBinary(slot.notify) };
  } catch {
    return { configPath, configExists, state: 'malformed', path: null, native: null };
  }
}

// ── Codex `[[hooks.*]]` lifecycle-bridge registration (#1107) ─────────────────
//
// The hooks bridge replaces screen-scraping for Codex turn state — but Codex
// will not run a hook the operator has not trusted, and it says NOTHING when it
// hasn't (no warning, no non-zero exit; measured, integrations/codex/README.md).
// So this lane's contract is approve-then-verify, never write-and-report-success:
//
//   register  writes the block and stamps WHEN it was written
//   status    reports 'written' (block present, never fired since) vs
//             'active' (the bridge LOGGED an event after the stamp — the only
//             proof the operator approved and Codex actually runs the hook)
//
// The stamp lives in `<wmux-home>/codex-hooks-install.json`; the evidence is
// `<wmux-home>/codex-hooks.log`, which the bridge appends one JSON line to per
// firing. ISO-8601 strings compare lexicographically, so "a log line newer
// than the stamp" is a string compare — same machine, so no clock-skew case.

export interface CodexHooksRegisterResult {
  configPath: string;
  /** 'absent' = Codex config missing; 'malformed' = unparseable; 'foreign' =
   *  a user hooks table we refuse to sit beside; 'manual' = a start marker
   *  with no end marker (hand-pasted block) we refuse to guess the bounds of;
   *  'unsupported-version'/'version-unknown' = the bisected 0.141.0 floor
   *  gate (fail closed); null = registered (wrote or already current). */
  skipped:
    | 'absent'
    | 'malformed'
    | 'foreign'
    | 'manual'
    | 'unsupported-version'
    | 'version-unknown'
    | null;
  wrote: boolean;
}

/** Path of the install stamp — when wmux last wrote/refreshed the block. */
export function codexHooksInstallStatePath(): string {
  return path.join(getWmuxHomeDir(), 'codex-hooks-install.json');
}

function readInstallStamp(): string | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(codexHooksInstallStatePath(), 'utf8')) as {
      installedAt?: unknown;
    };
    return typeof parsed.installedAt === 'string' ? parsed.installedAt : null;
  } catch {
    return null;
  }
}

function writeInstallStamp(at: Date = new Date()): void {
  writeFileAtomic(codexHooksInstallStatePath(), `${JSON.stringify({ installedAt: at.toISOString() }, null, 2)}\n`);
}

/** True when the hooks bridge logged after the block was last written: the
 *  operator approved it and Codex runs it (readCodexHooksStatus's 'active'). */
function hooksFiredSinceInstall(): boolean {
  const lastFiredAt = readLastFiredAt();
  const stamp = readInstallStamp();
  return !!lastFiredAt && (!stamp || lastFiredAt > stamp);
}

/** Newest bridge log timestamp, or null when the bridge has never logged.
 *  Never throws: an unreadable log is "no evidence", which renders as
 *  'written' — the honest side of the dichotomy. */
function readLastFiredAt(): string | null {
  let text: string;
  try {
    text = fs.readFileSync(path.join(getWmuxHomeDir(), 'codex-hooks.log'), 'utf8');
  } catch {
    return null;
  }
  let newest: string | null = null;
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const entry = JSON.parse(trimmed) as { ts?: unknown };
      if (typeof entry.ts === 'string' && (!newest || entry.ts > newest)) newest = entry.ts;
    } catch {
      // A torn/partial line (crash between write and newline) is skipped.
    }
  }
  return newest;
}

/** Trust annotations are metadata, not user-owned hook definitions. */
function hasForeignCodexHooks(parsed: Record<string, unknown>): boolean {
  if (!Object.prototype.hasOwnProperty.call(parsed, 'hooks')) return false;
  const hooks = parsed.hooks;
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) return true;
  return Object.keys(hooks).some((key) => key !== 'state');
}

/**
 * Write/refresh the wmux hooks block in Codex's config.toml and stamp the
 * install time. Idempotent; skip-if-foreign; version-gated (fail closed —
 * 0.140.0 parses the block, advertises the feature, and silently fires
 * nothing, so anything we cannot prove >= 0.141.0 is refused).
 *
 * WRITING IS NOT INSTALLING: until the operator approves the hook in Codex it
 * will not run, silently. The honest "done" is readCodexHooksStatus() ===
 * 'active', i.e. a bridge log entry newer than the stamp.
 */
export function registerCodexHooks(
  home: string,
  bridgeScript: string,
  codexVersionOutput: string | null,
  native?: string | null,
): CodexHooksRegisterResult {
  const target = getMcpTarget('codex');
  if (!target) return { configPath: '', skipped: 'absent', wrote: false };
  const configPath = target.configPath(home);
  if (!fs.existsSync(configPath)) return { configPath, skipped: 'absent', wrote: false };
  if (codexVersionOutput === null) {
    return { configPath, skipped: 'version-unknown', wrote: false };
  }
  if (!codexVersionSupportsHooks(codexVersionOutput)) {
    return { configPath, skipped: 'unsupported-version', wrote: false };
  }

  let text: string;
  let parsed: Record<string, unknown>;
  try {
    text = fs.readFileSync(configPath, 'utf8');
    parsed = parseConfig(text, 'toml');
  } catch {
    return { configPath, skipped: 'malformed', wrote: false };
  }

  const block = findCodexHooksBlock(text);
  if (block && 'unterminated' in block) {
    return { configPath, skipped: 'manual', wrote: false };
  }
  // No marker of ours + hook definitions → the user (or another tool) owns
  // hooks here. Appending ours would coexist structurally (array-of-tables),
  // but silently injecting wmux into a hand-managed hooks config is the
  // notify lane's decision 1 applied one level wider.
  if (!block && hasForeignCodexHooks(parsed)) {
    return { configPath, skipped: 'foreign', wrote: false };
  }
  const current = block ? block.commandNative : null;
  // What a render for that binary would actually run here: on Windows a path
  // with a space keeps node in `commandWindows`.
  let runtime = codexHookRunsNative(bridgeScript, desiredRuntime(current, native,
    (binary) => cachedCodexNativePins(binary, { hooks: bridgeScript, thread: threadBeside(bridgeScript) })?.hooks));
  const structureCurrent = !!block && !!block.commandPath
    && block.commandPath.replace(/\\/g, '/') === bridgeScript.replace(/\\/g, '/')
    && CODEX_HOOK_EVENTS.every((event) =>
      block.text.includes(`[[hooks.${event}]]`) && block.text.includes(`[[hooks.${event}.hooks]]`));
  // Codex trusts a hook by a hash of its definition, so a new command line is
  // untrusted until the operator approves it again, and until then it runs
  // nothing, silently. A block that has fired since it was written is trusted
  // and working, so it keeps its runtime when that runtime still works on its
  // own: node, or the Codex entries' own native copy, which hands every run
  // to node when its pins no longer match. A block naming any other binary
  // (the shared wmux-native an older wmux may replace), or one that is gone,
  // switches anyway.
  const keepsWorking = !current || (isCodexNativeCopy(current) && fs.existsSync(current));
  if (structureCurrent && !sameProgram(current, runtime) && keepsWorking && hooksFiredSinceInstall()) {
    runtime = current;
  }
  if (structureCurrent && sameProgram(current, runtime)) {
    // Already ours and structurally current (same bridge path, every event
    // section present — Codex's own trust annotations inside the region are
    // none of our business and are preserved by NOT rewriting). Re-stamp ONLY
    // when the stamp is missing, so idempotent re-runs never move the
    // goalposts past firing evidence.
    if (!readInstallStamp()) {
      // A block that already fired keeps that evidence: the stamp goes just
      // before its last firing, so it stays 'active' (and keeps its runtime)
      // on the next run instead of reading as written-but-never-fired.
      const lastFiredAt = readLastFiredAt();
      const firedAt = lastFiredAt ? Date.parse(lastFiredAt) : NaN;
      writeInstallStamp(Number.isFinite(firedAt) ? new Date(firedAt - 1) : new Date());
    }
    return { configPath, skipped: null, wrote: false };
  }

  let newText: string;
  try {
    newText = upsertCodexHooksToml(text, bridgeScript, runtime);
  } catch {
    return { configPath, skipped: 'malformed', wrote: false };
  }
  if (newText !== text) replaceConfig(configPath, text, newText); // write errors propagate
  writeInstallStamp();
  return { configPath, skipped: null, wrote: newText !== text };
}

/** Remove the wmux-owned hooks block (marker-bounded; foreign untouched). */
export function unregisterCodexHooks(home: string): { configPath: string; removed: boolean } {
  const target = getMcpTarget('codex');
  if (!target) return { configPath: '', removed: false };
  const configPath = target.configPath(home);
  if (!fs.existsSync(configPath)) return { configPath, removed: false };
  let text: string;
  try {
    text = fs.readFileSync(configPath, 'utf8');
  } catch {
    return { configPath, removed: false };
  }
  let newText: string;
  try {
    newText = removeCodexHooksToml(text);
  } catch {
    return { configPath, removed: false };
  }
  if (newText === text) return { configPath, removed: false };
  replaceConfig(configPath, text, newText);
  // Reset the evidence window: a block re-added later (e.g. by the manual
  // README flow, which writes no stamp) must not read as ACTIVE on firings
  // logged while the removed block was in place.
  try { writeInstallStamp(); } catch { /* status then keeps the older window */ }
  return { configPath, removed: true };
}

export interface CodexHooksStatus {
  configPath: string;
  configExists: boolean;
  /** 'written' = block present but the bridge has NOT fired since it was
   *  written — Codex is silently ignoring the hook until the operator
   *  approves it; 'active' = a bridge log entry postdates the install stamp,
   *  i.e. approved AND running; 'stale' = marker-owned block points at a
   *  different bridge path (older manual install / moved file); 'foreign' =
   *  a user hooks table; 'malformed'; 'none'. */
  state: 'written' | 'active' | 'stale' | 'foreign' | 'malformed' | 'none';
  /** The bridge path named in the block, when the block is ours. */
  path: string | null;
  /** Newest bridge log timestamp (proof of firing), when any exists. */
  lastFiredAt: string | null;
}

/** Read-only snapshot of the Codex hooks lane. Never creates / throws. */
export function readCodexHooksStatus(home: string, managedBridgeScript: string): CodexHooksStatus {
  const target = getMcpTarget('codex');
  const configPath = target ? target.configPath(home) : '';
  let configExists = false;
  try {
    configExists = fs.statSync(configPath).isFile();
  } catch {
    configExists = false;
  }
  if (!configExists) return { configPath, configExists, state: 'none', path: null, lastFiredAt: null };
  let text: string;
  let parsed: Record<string, unknown>;
  try {
    text = fs.readFileSync(configPath, 'utf8');
    parsed = parseConfig(text, 'toml');
  } catch {
    return { configPath, configExists, state: 'malformed', path: null, lastFiredAt: null };
  }
  const block = findCodexHooksBlock(text);
  if (!block && hasForeignCodexHooks(parsed)) {
    return { configPath, configExists, state: 'foreign', path: null, lastFiredAt: null };
  }
  if (!block) {
    return { configPath, configExists, state: 'none', path: null, lastFiredAt: null };
  }
  if ('unterminated' in block) {
    // Ours-shaped (a marker is ours by construction) but unbounded: treat as
    // stale so the operator is told to re-run rather than as absent.
    return { configPath, configExists, state: 'stale', path: null, lastFiredAt: null };
  }
  const pathMatches = !!block.commandPath
    && block.commandPath.replace(/\\/g, '/') === managedBridgeScript.replace(/\\/g, '/');
  // A block naming a native bridge that is gone fails every event: stale.
  const structureCurrent = pathMatches && CODEX_HOOK_EVENTS.every((event) =>
    block.text.includes(`[[hooks.${event}]]`) && block.text.includes(`[[hooks.${event}.hooks]]`))
    && (!block.commandNative || fs.existsSync(block.commandNative));
  const lastFiredAt = readLastFiredAt();
  const stamp = readInstallStamp();
  if (!structureCurrent) {
    return { configPath, configExists, state: 'stale', path: block.commandPath, lastFiredAt };
  }
  // Active = the bridge logged at least once AFTER the block was written. No
  // stamp (a manual install predating the installer) degrades to "ever fired"
  // — the honest floor for a block we did not write.
  const firedPostInstall = !!lastFiredAt && (!stamp || lastFiredAt > stamp);
  return {
    configPath,
    configExists,
    state: firedPostInstall ? 'active' : 'written',
    path: block.commandPath,
    lastFiredAt,
  };
}
