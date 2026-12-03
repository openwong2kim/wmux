// Format-aware MCP-config read/write, shared by McpRegistrar (main) and the
// `wmux mcp` CLI so both registration paths behave identically.
//
// READ  — parse the file to inspect the wmux entry (status,
//          idempotency, foreign-key detection). TOML is parsed with smol-toml;
//          JSON with a proto-pollution-guarded JSON.parse.
// WRITE — JSON is object-merge + 2-space re-stringify (JSON has no comments, so
//          a round-trip is lossless). TOML is a SURGICAL text edit: an upsert
//          rewrites only the `command` and `args` of the `[mcp_servers.<key>]`
//          table (or appends the table), a removal drops the table and its
//          child sub-tables; every other byte — comments,
//          ordering, and quoted Windows-path keys like `[projects.'d:\wmux']` —
//          is preserved untouched. (A smol-toml round-trip was rejected: its
//          stringify silently drops backslashes in literal-string keys,
//          corrupting Codex's project-trust tables. `codex mcp add` itself does
//          a surgical append; this matches it.)
//
//   ┌─ upsertMcpServer ────────────────────────────────────────────────┐
//   │ resolve args = [script, ...profile flags, ...residual] (wmuxEntryArgs) │
//   │ json:  parse → mcpServers[key] = {command:'node', args}            │
//   │        → JSON.stringify(2-space)                                   │
//   │ toml:  find [mcp_servers.<key>] → set command/args, else append    │
//   └────────────────────────────────────────────────────────────────────┘
//
// PROFILE — the surface the registered server launches with (DEFAULT_HOST_
// PROFILE below) is threaded through upsertMcpServer to every writer, so one
// constant decides what a fresh registration gets. An explicit caller profile
// wins; omitting it preserves the profile already on disk, which is what keeps
// an automatic re-registration from undoing a user's `--core`.

import { parse as parseTomlText } from 'smol-toml';
import type { McpConfigFormat } from './mcpTargets';
import { CORE_MODE_ARG } from './coreSurface';
import { COMMANDER_MODE_ARG } from './commanderSurface';
import { stripBom } from './stripBom';

/** Thrown when a config file is present but unparseable. Callers choose: abort
 *  a write (never clobber a file we can't understand) vs. report "not
 *  registered" for a read. */
export class ConfigParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigParseError';
  }
}

export interface McpServerEntry {
  command: string | null;
  args: string[];
}

// The wmux MCP entry shape written into every target. `node` (not the Electron
// execPath) + the absolute bundle script. No `env` field — Claude Code may
// replace rather than merge the subprocess environment.
//
// The launch-time surface profile rides in `args`, not `env`, on purpose:
// Claude Code may replace the subprocess environment, so an env-carried profile
// could silently change between launches.
export type WmuxMcpEntryProfile = 'full' | 'core';

/**
 * The profile every registration path writes unless the user asks for another.
 *
 * `full`, deliberately: the browser tools are first-class here — an agent
 * driving the workspace browser is a headline capability, and it works with
 * nothing to wire up precisely because the default registration carries
 * `browser_*`. `core` is an opt-in for hosts that do not need the browser
 * surface and would rather not pay ~27 KB of `tools/list` schema for it.
 *
 * ONE owner for the value: every writer resolves through here, so changing the
 * product default is a one-line change rather than an audit of each caller.
 */
export const DEFAULT_HOST_PROFILE: WmuxMcpEntryProfile = 'full';

/** Every argv flag that selects a launch profile. Used to READ a profile back
 *  off an existing entry, which is what makes a rewrite preserve the user's
 *  choice. `--commander` is included because it must survive a rewrite too,
 *  even though no host-config writer ever emits it (the deck brain adapters
 *  pass it at spawn time). */
const PROFILE_FLAGS: readonly string[] = [CORE_MODE_ARG, COMMANDER_MODE_ARG];

/** The argv flags a profile contributes. `full` is the bare surface — it adds
 *  no flag at all, which is also why it stays wire-compatible with every entry
 *  wmux has ever written. */
function profileFlags(profile: WmuxMcpEntryProfile): string[] {
  return profile === 'core' ? [CORE_MODE_ARG] : [];
}

/** The profile flags an already-written entry carries, in argv order,
 *  de-duplicated (a hand-edited `--core --core` collapses to one). Empty for a
 *  `full` entry, a missing entry, or a foreign one. args[0] is the script path,
 *  never a flag, so it is skipped. */
export function entryProfileFlags(entry: McpServerEntry | null): string[] {
  if (!entry) return [];
  return [...new Set(entry.args.slice(1).filter((arg) => PROFILE_FLAGS.includes(arg)))];
}

/** Everything after the script path that is NOT a profile flag: a token the
 *  user added by hand, or one written by a NEWER wmux than the one rewriting
 *  this file. */
function entryResidualArgs(entry: McpServerEntry | null): string[] {
  if (!entry) return [];
  return entry.args.slice(1).filter((arg) => !PROFILE_FLAGS.includes(arg));
}

/**
 * The full `args` array for a wmux entry: the script, the profile flags, then
 * every other token the existing entry carried.
 *
 * `profile` is the CALLER'S EXPLICIT CHOICE and always wins — that is how
 * `wmux mcp register --profile full` walks a config back off `core`. Omitting
 * it means "I have no opinion", which is the case for every automatic
 * re-registration (app boot, path refresh). Those PRESERVE whatever profile the
 * entry already carries and fall back to {@link DEFAULT_HOST_PROFILE} only for
 * an entry that does not exist yet. Without that, a routine path refresh would
 * silently undo a user's `--core` on the next launch.
 *
 * RESIDUAL TOKENS PASS THROUGH VERBATIM, and that is load-bearing: this
 * function REWRITES only the args it recognises. Rebuilding the array from a
 * whitelist instead would make every automatic re-registration quietly delete a
 * token wmux did not put there — a user's own addition, or a flag from a newer
 * wmux sharing the config (two installs, or a downgrade). The registration path
 * is not a place to have opinions about argv it does not own.
 */
/**
 * What a wmux entry launches: `node <script>` (the bundle or the node shim),
 * or the native launcher `<binary> mcp-shim`. A bare string is a node script.
 * Both shapes put the profile flags and residual tokens after the same slot
 * (the script, or `mcp-shim`), so switching between them keeps them.
 */
export type WmuxLauncher = { kind: 'node'; script: string } | { kind: 'native'; binary: string };
export type WmuxLauncherInput = WmuxLauncher | string;

function asLauncher(launcher: WmuxLauncherInput): WmuxLauncher {
  return typeof launcher === 'string' ? { kind: 'node', script: launcher } : launcher;
}

/** The `command` a launcher is written with. */
export function launcherCommand(launcher: WmuxLauncherInput): string {
  const l = asLauncher(launcher);
  return l.kind === 'node' ? 'node' : l.binary;
}

export function wmuxEntryArgs(
  launcher: WmuxLauncherInput,
  profile?: WmuxMcpEntryProfile,
  existing?: McpServerEntry | null,
): string[] {
  const l = asLauncher(launcher);
  const entry = existing ?? null;
  const existingFlags = entryProfileFlags(entry);
  const flags = profile
    ? profileFlags(profile)
    : (existingFlags.length > 0 ? existingFlags : profileFlags(DEFAULT_HOST_PROFILE));
  return [l.kind === 'node' ? l.script : 'mcp-shim', ...flags, ...entryResidualArgs(entry)];
}

export function wmuxMcpEntry(
  launcher: WmuxLauncherInput,
  profile: WmuxMcpEntryProfile = DEFAULT_HOST_PROFILE,
): McpServerEntry & { command: string } {
  return { command: launcherCommand(launcher), args: wmuxEntryArgs(launcher, profile) };
}

/** The container key that holds MCP server definitions for a given format.
 *  Codex (toml) uses `mcp_servers`; Claude/Gemini (json) use `mcpServers`. */
function serversKey(format: McpConfigFormat): 'mcp_servers' | 'mcpServers' {
  return format === 'toml' ? 'mcp_servers' : 'mcpServers';
}

/**
 * Parse a config file's text into a plain object. Empty/whitespace input is a
 * fresh file → `{}`. Throws {@link ConfigParseError} on malformed input.
 */
export function parseConfig(text: string, format: McpConfigFormat): Record<string, unknown> {
  const bare = stripBom(text);
  if (!bare.trim()) return {};
  let parsed: unknown;
  try {
    parsed = format === 'json'
      ? JSON.parse(bare, (key, value) =>
          key === '__proto__' || key === 'constructor' || key === 'prototype' ? undefined : value)
      : parseTomlText(bare);
  } catch (e) {
    throw new ConfigParseError(e instanceof Error ? e.message : String(e));
  }
  // The config root must be a plain object/table — a top-level array or scalar
  // (or `null`) is not a usable config and must not be silently accepted.
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ConfigParseError('config root is not a table/object');
  }
  // If the server container is present it must be a table, not an array — an
  // array `mcpServers` would corrupt entry lookups / writes.
  const servers = (parsed as Record<string, unknown>)[serversKey(format)];
  if (servers !== undefined && (servers === null || typeof servers !== 'object' || Array.isArray(servers))) {
    throw new ConfigParseError(`"${serversKey(format)}" is not a table/object`);
  }
  return parsed as Record<string, unknown>;
}

/** Read a single MCP server entry from already-parsed config, or null. */
export function getMcpServerEntry(
  parsed: Record<string, unknown>,
  format: McpConfigFormat,
  key: string,
): McpServerEntry | null {
  const container = parsed[serversKey(format)];
  if (!container || typeof container !== 'object') return null;
  const entry = (container as Record<string, unknown>)[key];
  if (!entry || typeof entry !== 'object') return null;
  const command = typeof (entry as { command?: unknown }).command === 'string'
    ? (entry as { command: string }).command
    : null;
  const rawArgs = (entry as { args?: unknown }).args;
  const args = Array.isArray(rawArgs)
    ? rawArgs.filter((a): a is string => typeof a === 'string')
    : [];
  return { command, args };
}

/** The native launcher's entry shape: `<dir>/wmux-native[.exe] mcp-shim …`.
 *  The profile flags follow `mcp-shim`, so args[0] sits where a node entry's
 *  script does and the flag readers above work on both shapes. */
function isNativeShimEntry(entry: McpServerEntry): boolean {
  return typeof entry.command === 'string'
    && /[\\/]wmux-native(?:\.exe)?$/.test(entry.command)
    && entry.args[0] === 'mcp-shim';
}

/** The binary of a native launcher entry, or null for any other entry. */
export function nativeLauncherOf(entry: McpServerEntry | null): string | null {
  return entry && isNativeShimEntry(entry) ? entry.command : null;
}

/** The path wmux wrote for a server key: the script (first arg) of a node
 *  entry, the binary of a native launcher entry, or null when the key is
 *  absent / malformed / foreign-shaped. */
export function getMcpServerScript(
  parsed: Record<string, unknown>,
  format: McpConfigFormat,
  key: string,
): string | null {
  const entry = getMcpServerEntry(parsed, format, key);
  if (entry && isNativeShimEntry(entry)) return entry.command;
  return entry && entry.args.length > 0 ? entry.args[0] : null;
}

/** True when an existing entry is wmux-owned: `node <script>` or the native
 *  launcher `<dir>/wmux-native[.exe] mcp-shim`. A foreign entry (different
 *  command, e.g. a user-authored `[mcp_servers.wmux]` pointing elsewhere)
 *  returns false so the caller leaves it untouched. */
export function isWmuxOwnedEntry(entry: McpServerEntry | null): boolean {
  return !!entry && ((entry.command === 'node' && entry.args.length >= 1) || isNativeShimEntry(entry));
}

// ── JSON writers (object round-trip — lossless, JSON has no comments) ────────

function upsertJson(text: string, key: string, command: string, args: string[]): string {
  const config = parseConfig(text, 'json');
  const servers = (config.mcpServers && typeof config.mcpServers === 'object'
    ? config.mcpServers
    : (config.mcpServers = {})) as Record<string, unknown>;
  // Merge over the existing entry, as the TOML writer does: only `command` and
  // `args` are ours to rewrite; `env`, `type`, timeouts and the rest stay.
  const existing = servers[key];
  const kept = existing && typeof existing === 'object' && !Array.isArray(existing) ? existing as Record<string, unknown> : {};
  servers[key] = { ...kept, command, args };
  return JSON.stringify(config, null, 2) + '\n';
}

function removeJson(text: string, keys: string[]): string {
  const config = parseConfig(text, 'json');
  const servers = config.mcpServers;
  if (!servers || typeof servers !== 'object') return text;
  let changed = false;
  for (const key of keys) {
    if ((servers as Record<string, unknown>)[key] !== undefined) {
      delete (servers as Record<string, unknown>)[key];
      changed = true;
    }
  }
  if (!changed) return text;
  if (Object.keys(servers as Record<string, unknown>).length === 0) delete config.mcpServers;
  return JSON.stringify(config, null, 2) + '\n';
}

// ── TOML surgical block writers (preserve every other byte) ──────────────────

function detectEol(text: string): '\r\n' | '\n' {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

/** Split a dotted TOML key path (`mcp_servers.'my-server'.env`) into unquoted
 *  segments, honoring basic- and literal-string quoting. */
function splitTomlKeyPath(path: string): string[] {
  const segs: string[] = [];
  let i = 0;
  while (i < path.length) {
    while (i < path.length && /\s/.test(path[i])) i++;
    if (i >= path.length) break;
    let seg = '';
    const ch = path[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      while (i < path.length && path[i] !== quote) {
        if (quote === '"' && path[i] === '\\') {
          // basic-string escape — keep the escaped char literally enough for
          // segment comparison (paths/keys don't rely on escape semantics here)
          seg += path[i + 1] ?? '';
          i += 2;
        } else {
          seg += path[i];
          i++;
        }
      }
      i++; // closing quote
    } else {
      while (i < path.length && path[i] !== '.') seg += path[i++];
      seg = seg.trim();
    }
    segs.push(seg);
    while (i < path.length && /\s/.test(path[i])) i++;
    if (path[i] === '.') i++;
  }
  return segs;
}

/** Classify a line as the header of our `mcp_servers.<key>` table, a child
 *  sub-table of it, or neither. Only a STANDARD single-bracket table `[t]` can
 *  be ours: an array-of-tables `[[t]]` is a different construct, and a mismatched
 *  `[t]]` / `[[t]` is malformed — both must be treated as "not ours" so we never
 *  replace/remove foreign array-of-tables. Quoted segments are honored. */
function classifyTomlHeader(line: string, key: string): 'exact' | 'child' | null {
  // Trailing inline comment after the close bracket is allowed (`[t] # note`).
  const m = line.match(/^\s*(\[\[?)\s*([^\]]*?)\s*(\]\]?)\s*(?:#.*)?$/);
  if (!m) return null;
  if (m[1] !== '[' || m[3] !== ']') return null; // [[array]] or mismatched → not ours
  const segs = splitTomlKeyPath(m[2]);
  if (segs.length < 2 || segs[0] !== 'mcp_servers' || segs[1] !== key) return null;
  return segs.length === 2 ? 'exact' : 'child';
}

function isAnyTableHeader(line: string): boolean {
  return /^\s*\[\[?[^\]]/.test(line);
}

/** Range [start, end) of the lines that are the `[mcp_servers.<key>]` table's
 *  own, child sub-tables (e.g. `[mcp_servers.<key>.env]`) included. null when
 *  absent. A comment past the last key belongs to what follows when a blank
 *  line or nothing at all separates it from the next header, so it stays; only
 *  a comment touching the last key, with neither of those, goes with the table.
 *  A wmux hooks marker is never the table's: it bounds another block. */
function findTomlBlockRange(lines: string[], key: string): [number, number] | null {
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if (classifyTomlHeader(lines[i], key) === 'exact') {
      start = i;
      break;
    }
  }
  if (start === -1) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (isAnyTableHeader(lines[i])) {
      // a child sub-table stays part of our block; any other table ends it
      if (classifyTomlHeader(lines[i], key) === 'child') continue;
      end = i;
      break;
    }
  }
  // Walk by value, not by line: a multi-line value can hold a line that reads
  // as a comment or a blank.
  let lastOwn = start;
  for (let i = start + 1; i < end; i++) {
    const eq = tomlKeyValueEq(lines[i]);
    if (eq !== -1) i = tomlValueEndRow(lines, i, eq);
    if (eq !== -1 || isAnyTableHeader(lines[i])) lastOwn = Math.min(i, end - 1);
  }
  let tail = lastOwn + 1;
  while (tail < end && isTableOwnComment(lines[tail])) tail++;
  const touchesNextHeader = tail === end && end < lines.length;
  return [start, touchesNextHeader ? lastOwn + 1 : tail];
}

function isTableOwnComment(line: string): boolean {
  return /^\s*#/.test(line)
    && !markerLine(CODEX_HOOKS_MANAGED_MARKER, line)
    && !markerLine(CODEX_HOOKS_MANAGED_END_MARKER, line);
}

/** Emit a key segment for a TOML header: bare when allowed, else basic-string. */
function tomlKeySegment(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key);
}

/** The canonical wmux block text (no leading/trailing blank lines). */
function tomlBlock(key: string, command: string, args: string[], eol: string): string {
  // JSON.stringify yields a valid TOML basic string for the path (escapes \ and
  // " the same way TOML does), so Windows backslash paths round-trip correctly.
  // Both writers are handed the SAME resolved `args` by upsertMcpServer rather
  // than each rebuilding one: two hand-kept arg lists would let a TOML host and
  // a JSON host end up on different surfaces.
  return [
    `[mcp_servers.${tomlKeySegment(key)}]`,
    `command = ${JSON.stringify(command)}`,
    `args = [${args.map((arg) => JSON.stringify(arg)).join(', ')}]`,
  ].join(eol);
}

/** Column just past the `=` of a key/value line (quoted key segments may hold
 *  `=` or `#`), or -1 for a blank line, a comment or anything else. */
function tomlKeyValueEq(line: string): number {
  if (/^\s*(?:#|$)/.test(line)) return -1;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"' || ch === "'") {
      for (i++; i < line.length && line[i] !== ch; i++) if (ch === '"' && line[i] === '\\') i++;
    } else if (ch === '=') {
      return i + 1;
    } else if (ch === '#') {
      return -1;
    }
  }
  return -1;
}

/** The last line of the value that starts at `lines[row]`, column `col`. A
 *  multi-line array, inline table or multi-line string spans several lines;
 *  brackets inside strings and comments do not count. */
function tomlValueEndRow(lines: string[], row: number, col: number): number {
  let depth = 0;
  let open = ''; // delimiter of a multi-line string that is still open
  for (let r = row; r < lines.length; r++) {
    const s = lines[r];
    for (let i = r === row ? col : 0; i < s.length; i++) {
      const ch = s[i];
      if (open) {
        if (open === '"""' && ch === '\\') {
          i++;
        } else if (s.startsWith(open, i)) {
          i += 2;
          while (s[i + 1] === open[0]) i++; // up to two quotes may end the content
          open = '';
        }
        continue;
      }
      if (ch === '#') break;
      if (ch === '"' || ch === "'") {
        if (s.startsWith(ch.repeat(3), i)) {
          open = ch.repeat(3);
          i += 2;
          continue;
        }
        for (i++; i < s.length && s[i] !== ch; i++) if (ch === '"' && s[i] === '\\') i++;
      } else if (ch === '[' || ch === '{') {
        depth++;
      } else if (ch === ']' || ch === '}') {
        depth--;
      }
    }
    if (!open && depth <= 0) return r;
  }
  return lines.length - 1;
}

function upsertToml(text: string, key: string, command: string, args: string[]): string {
  const eol = detectEol(text);
  const lines = text.split(/\r?\n/);
  const blockLines = tomlBlock(key, command, args, eol).split(eol);
  const start = lines.findIndex((line) => classifyTomlHeader(line, key) === 'exact');
  let result: string[];
  if (start !== -1) {
    // Update the table in place: only its own `command` and `args` are
    // rewritten. Every other key, comment and child table (the user's
    // `[mcp_servers.<key>.tools.*]` approvals, `env`, `startup_timeout_sec`…)
    // stays as it is. The new pair goes where the first of the old two was.
    const body: string[] = [];
    let at = -1;
    let row = start + 1;
    while (row < lines.length && !isAnyTableHeader(lines[row])) {
      const eq = tomlKeyValueEq(lines[row]);
      const last = eq === -1 ? row : tomlValueEndRow(lines, row, eq);
      const segs = eq === -1 ? [] : splitTomlKeyPath(lines[row].slice(0, eq - 1));
      if (segs.length === 1 && (segs[0] === 'command' || segs[0] === 'args')) {
        if (at === -1) at = body.length;
      } else {
        body.push(...lines.slice(row, last + 1));
      }
      row = last + 1;
    }
    body.splice(at === -1 ? 0 : at, 0, ...blockLines.slice(1));
    result = [...lines.slice(0, start + 1), ...body, ...lines.slice(row)];
  } else {
    // Append after the existing content with one blank-line separator.
    const trimmed = [...lines];
    while (trimmed.length && trimmed[trimmed.length - 1].trim() === '') trimmed.pop();
    result = trimmed.length ? [...trimmed, '', ...blockLines] : [...blockLines];
  }
  // End with exactly one trailing newline (no accumulated blank lines).
  while (result.length && result[result.length - 1].trim() === '') result.pop();
  return result.join(eol) + eol;
}

function removeToml(text: string, keys: string[]): string {
  const eol = detectEol(text);
  let lines = text.split(/\r?\n/);
  let changed = false;
  for (const key of keys) {
    const range = findTomlBlockRange(lines, key);
    if (!range) continue;
    const [start, end] = range;
    lines = [...lines.slice(0, start), ...lines.slice(end)];
    changed = true;
  }
  if (!changed) return text;
  // Collapse 3+ consecutive blank lines left behind, trim trailing blanks.
  return lines.join(eol).replace(new RegExp(`(?:${eol === '\r\n' ? '\\r\\n' : '\\n'}){3,}`, 'g'), eol + eol).replace(/\s*$/, '') + eol;
}

// ── Unified text→text API used by McpRegistrar + CLI ─────────────────────────

/** Run an edit on the text without its byte order mark and put the mark back,
 *  so the file stays as its last writer saved it. The editors work line by
 *  line, and a mark left on the first line would hide a table header there. */
function keepingBom(text: string, edit: (bare: string) => string): string {
  const bare = stripBom(text);
  if (bare === text) return edit(text);
  const out = edit(bare);
  return out ? text[0] + out : out;
}

/** Return new file text with `key` set to the wmux `node <script>` entry.
 *  Throws ConfigParseError if the existing text is malformed (caller aborts).
 *
 *  `profile` is the caller's explicit choice; omit it to preserve whatever
 *  profile the existing entry carries (see {@link wmuxEntryArgs}). */
export function upsertMcpServer(
  text: string,
  format: McpConfigFormat,
  key: string,
  launcher: WmuxLauncherInput,
  profile?: WmuxMcpEntryProfile,
): string {
  return keepingBom(text, (bare) => {
    // Validate parseability up-front so a malformed file aborts instead of being
    // clobbered (TOML append would otherwise blindly tack a block onto garbage).
    const parsed = parseConfig(bare, format);
    const command = launcherCommand(launcher);
    const args = wmuxEntryArgs(launcher, profile, getMcpServerEntry(parsed, format, key));
    const out = format === 'json' ? upsertJson(bare, key, command, args) : upsertToml(bare, key, command, args);
    // Never RETURN invalid TOML: the line-based surgical editor can't target an
    // inline-table entry (`wmux = { ... }` under `[mcp_servers]`) and would append
    // a duplicate table. Validate the output and throw rather than hand a caller a
    // string it might persist. (JSON re-stringify is always valid.)
    if (format === 'toml') parseConfig(out, format);
    return out;
  });
}

/** Return new file text with the given wmux keys removed (only those keys). */
export function removeMcpServers(
  text: string,
  format: McpConfigFormat,
  keys: string[],
): string {
  return keepingBom(text, (bare) => {
    parseConfig(bare, format);
    return format === 'json' ? removeJson(bare, keys) : removeToml(bare, keys);
  });
}

// ── Codex `notify` (root-level array) read/write ─────────────────────────────
//
// Codex's `notify` is a SINGLE root-level slot (`notify = ["prog", "args"...]`)
// spawned on agent-turn-complete. wmux registers its resume-capture bridge here.
// Unlike `mcp_servers.<key>` (a namespaced table where wmux and the user coexist),
// there is exactly one notify — so wmux only ever writes it when it is ABSENT or
// already wmux-owned, never over a foreign one (codex-resume-support eng review,
// decision 1: skip-if-foreign). Root keys must precede tables in TOML, so the
// insert lands before the first table header.

/** Basename of the wmux Codex notify bridge — how we recognize our own entry. */
export const CODEX_NOTIFY_BASENAME = 'wmux-codex-notify.mjs';

/** Read the root `notify` value (array of string tokens), or null when absent /
 *  not an array. Non-string elements are dropped (a shape we don't own). */
export function getNotify(parsed: Record<string, unknown>): string[] | null {
  const n = parsed['notify'];
  if (!Array.isArray(n)) return null;
  return n.filter((x): x is string => typeof x === 'string');
}

/** True for the path of the native bridge (core/wmux-native): its basename
 *  is `wmux-codex-native` (the Codex entries' own copy) or `wmux-native`, with
 *  `.exe` on Windows. */
export function isCodexNativeBinary(program: string): boolean {
  return /(?:^|[\\/])wmux(?:-codex)?-native(?:\.exe)?$/i.test(program);
}

/** True when the notify entry is wmux-owned: `["node", "<…/wmux-codex-notify.mjs>"]`,
 *  or the native form `["<…/wmux-native>", "<…/wmux-codex-notify.mjs>"]`.
 *  A foreign notify (user's own program) returns false so we leave it untouched. */
export function isWmuxOwnedNotify(notify: string[] | null): boolean {
  return (
    !!notify &&
    notify.length >= 2 &&
    typeof notify[1] === 'string' &&
    (notify[0] === 'node'
      ? notify[1].replace(/\\/g, '/').endsWith(CODEX_NOTIFY_BASENAME)
      // The native binary dispatches on the exact basename only.
      : isCodexNativeBinary(notify[0]) && notify[1].split(/[\\/]/).pop() === CODEX_NOTIFY_BASENAME)
  );
}

/**
 * The last line of the root key value that starts on `lines[start]`: the
 * same line, or the line that closes a multi-line array (a formatter's
 * layout). Brackets inside basic and literal strings and after a comment do
 * not count. A value that never closes ends at `start`.
 */
function rootValueEnd(lines: readonly string[], start: number): number {
  let depth = 0;
  for (let i = start; i < lines.length; i++) {
    const line = lines[i];
    let j = i === start ? line.indexOf('=') + 1 : 0;
    let quote: '"' | "'" | null = null;
    for (; j < line.length; j++) {
      const c = line[j];
      if (quote) {
        if (quote === '"' && c === '\\') j++;
        else if (c === quote) quote = null;
      } else if (c === '"' || c === "'") quote = c;
      else if (c === '#') break;
      else if (c === '[') depth++;
      else if (c === ']') depth--;
    }
    if (depth <= 0) return i;
  }
  return start;
}

/** The native binary a wmux-owned notify entry runs, or null for the node
 *  form (and for any entry that is not wmux's). */
export function codexNotifyNativeBinary(notify: string[] | null): string | null {
  return notify && isWmuxOwnedNotify(notify) && notify[0] !== 'node' ? notify[0] : null;
}

/** The canonical wmux notify line for a script path: `node` runs it, or the
 *  native bridge when `native` names one (the script stays in argv, so the
 *  entry is still recognised by its basename). JSON.stringify yields a valid
 *  TOML basic string (escapes \ and " like TOML), so Windows backslash paths
 *  round-trip. The entry is an argv, never a shell line: no quoting rule. */
function notifyLineText(scriptPath: string, native: string | null): string {
  return `notify = [${JSON.stringify(native ?? 'node')}, ${JSON.stringify(scriptPath)}]`;
}

/**
 * Return new TOML text with a root-level `notify = ["node", <script>]`, replacing
 * an existing ROOT `notify = …` line in place, or inserting one before the first
 * table header (TOML requires root keys before tables). Every other byte —
 * comments, ordering, quoted project keys — is preserved. Caller has already
 * decided the slot is ours-or-absent (skip-if-foreign lives in registerCodexNotify).
 */
export function upsertNotifyToml(text: string, scriptPath: string, native: string | null = null): string {
  return keepingBom(text, (bare) => upsertNotifyBare(bare, scriptPath, native));
}

function upsertNotifyBare(text: string, scriptPath: string, native: string | null): string {
  parseConfig(text, 'toml'); // abort on malformed rather than append to garbage
  const eol = detectEol(text);
  const lines = text.split(/\r?\n/);
  const line = notifyLineText(scriptPath, native);

  let firstTable = lines.length;
  for (let i = 0; i < lines.length; i++) {
    if (isAnyTableHeader(lines[i])) { firstTable = i; break; }
  }
  // Replace an existing ROOT notify (only searched before the first table — a
  // `notify` under a table belongs to that table's namespace, not the root).
  for (let i = 0; i < firstTable; i++) {
    if (/^\s*notify\s*=/.test(lines[i])) {
      lines.splice(i, rootValueEnd(lines, i) - i + 1, line);
      const out = lines.join(eol);
      parseConfig(out, 'toml'); // never return unparseable TOML
      return out;
    }
  }
  let out: string;
  if (firstTable < lines.length) {
    lines.splice(firstTable, 0, line); // insert as the last root key, before the first table
    out = lines.join(eol);
  } else {
    // No tables — append as the last root key with exactly one trailing newline.
    const trimmed = [...lines];
    while (trimmed.length && trimmed[trimmed.length - 1].trim() === '') trimmed.pop();
    trimmed.push(line);
    out = trimmed.join(eol) + eol;
  }
  parseConfig(out, 'toml');
  return out;
}

/** Return new TOML text with a wmux-owned root `notify` line removed. Leaves a
 *  foreign notify untouched. No-op (returns input) when absent/foreign. */
export function removeNotifyToml(text: string): string {
  return keepingBom(text, (bare) => removeNotifyBare(bare));
}

function removeNotifyBare(text: string): string {
  const parsed = parseConfig(text, 'toml');
  if (!isWmuxOwnedNotify(getNotify(parsed))) return text;
  const eol = detectEol(text);
  const lines = text.split(/\r?\n/);
  let firstTable = lines.length;
  for (let i = 0; i < lines.length; i++) {
    if (isAnyTableHeader(lines[i])) { firstTable = i; break; }
  }
  for (let i = 0; i < firstTable; i++) {
    if (/^\s*notify\s*=/.test(lines[i])) {
      lines.splice(i, rootValueEnd(lines, i) - i + 1);
      const out = lines.join(eol);
      parseConfig(out, 'toml');
      return out;
    }
  }
  return text;
}

// ── Codex `[[hooks.*]]` lifecycle-bridge block read/write ─────────────────────
//
// wmux's Codex hooks bridge (#1107) registers as array-of-tables under
// `[[hooks.<Event>]]` in config.toml. Unlike the single-slot `notify` line,
// array-of-tables can COEXIST with a user's own hooks — so the wmux-owned
// region is bracketed by start/end marker comments, and every surgical edit is
// bounded by exactly those markers: a refresh replaces precisely what wmux
// rendered, never a foreign `[[hooks.*]]` section a user appended after ours,
// and never more of ours than the region even after Codex annotates sections
// with on-disk trust state (`enabled` / `trusted_hash`) that a naive rewrite
// would silently destroy — un-trusting the hook, the exact silent failure this
// whole lane exists to prevent.
//
// The renderer and the version gate are TS mirrors of the dependency-free
// source of truth in integrations/codex/hooks/wmuxHooks.mjs (a bridge-side
// module src/ cannot require() as ESM). A lockstep test asserts the copies are
// byte-identical, the same discipline hookBridge.lockstep.test.ts applies.

/** Basename of the wmux Codex hooks bridge. */
export const CODEX_HOOKS_BRIDGE_BASENAME = 'wmux-codex-hooks-bridge.mjs';

/** Marker comments bracketing the wmux-owned `[[hooks.*]]` region. */
export const CODEX_HOOKS_MANAGED_MARKER = 'wmux-managed: codex-hooks-bridge';
export const CODEX_HOOKS_MANAGED_END_MARKER = 'wmux-managed: codex-hooks-bridge end';

/** The events wmux registers — mirrors CODEX_HOOK_EVENTS in wmuxHooks.mjs. */
export const CODEX_HOOK_EVENTS: readonly string[] = [
  'SessionStart',
  'UserPromptSubmit',
  'Stop',
  'PermissionRequest',
];

/** Codex's own hook timeout; mirrors CODEX_HOOK_TIMEOUT_MS in wmuxHooks.mjs. */
export const CODEX_HOOK_TIMEOUT_MS = 2500;

/**
 * A path a host shell takes as one word when it LEADS the command line, with
 * no quotes: PowerShell reads a line that starts with a quoted token as a
 * string expression and does not run it (#1882), and cmd and POSIX shells
 * split an unquoted path on spaces. So the native binary leads the Windows
 * command only when its path is plain: letters, digits and `_.:\/-`.
 */
const PLAIN_COMMAND_PATH = /^[A-Za-z0-9_.:\\/-]+$/;

/** `"` ends a quote; `$` and the backtick expand in POSIX shells and
 *  PowerShell, `%` in cmd: a double-quoted path holding one is not literal. */
const SHELL_UNSAFE_QUOTED = /["$`%\r\n]/;

/**
 * The two hook command lines: `command` (run by Codex's POSIX shell) and
 * `commandWindows`. The node form, `node "<bridge>"`, unless `native` names
 * the native bridge; then `"<native>" "<bridge>"` on POSIX and
 * `<native> "<bridge>"` on Windows, each only where that quoting is literal in
 * every shell that may run it, else that line keeps the node form. The bridge
 * stays in argv either way: the entry is recognised by it, and the native
 * binary hands the run to it when it is newer than the binary.
 */
export function codexHookCommands(bridgeScript: string, native: string | null = null): { command: string; commandWindows: string } {
  const node = `node "${bridgeScript}"`;
  if (!native || SHELL_UNSAFE_QUOTED.test(native)) return { command: node, commandWindows: node };
  return {
    command: `"${native}" "${bridgeScript}"`,
    commandWindows: PLAIN_COMMAND_PATH.test(native) ? `${native} "${bridgeScript}"` : node,
  };
}

/**
 * The native binary a block rendered for `native` actually runs on
 * `platform`: Codex on Windows runs `commandWindows`, which keeps the node
 * form for a binary path PowerShell would not run bare.
 */
export function codexHookRunsNative(bridgeScript: string, native: string | null, platform: NodeJS.Platform = process.platform): string | null {
  const { command, commandWindows } = codexHookCommands(bridgeScript, native);
  return parseCodexHookCommand(platform === 'win32' ? commandWindows : command)?.native ?? null;
}

/**
 * Render the wmux-owned `[[hooks.*]]` block. Without `native`, byte-identical
 * to `renderCodexHooksToml` in integrations/codex/hooks/wmuxHooks.mjs — the
 * lockstep test in __tests__/configIO.test.ts is what keeps them together.
 */
export function renderCodexHooksBlockToml(bridgeScript: string, native: string | null = null): string {
  const { command, commandWindows } = codexHookCommands(bridgeScript, native);
  const lines = [`# ${CODEX_HOOKS_MANAGED_MARKER}`];
  for (const event of CODEX_HOOK_EVENTS) {
    lines.push(
      '',
      `[[hooks.${event}]]`,
      'matcher = "*"',
      `[[hooks.${event}.hooks]]`,
      'type = "command"',
      `command = ${JSON.stringify(command)}`,
      `commandWindows = ${JSON.stringify(commandWindows)}`,
      `timeout = ${CODEX_HOOK_TIMEOUT_MS}`,
      'async = false',
    );
  }
  lines.push('', `# ${CODEX_HOOKS_MANAGED_END_MARKER}`);
  return lines.join('\n') + '\n';
}

function markerLine(marker: string, line: string): boolean {
  return line.trim() === `# ${marker}`;
}

export interface CodexHooksBlockRegion {
  /** Inclusive line indices of the wmux-owned region: the start marker through
   *  the end marker, or through the last line of our own tables when another
   *  tool wrote a table inside the markers (see `orphanEndMarker`). */
  start: number;
  end: number;
  /** Line index of an end marker left BELOW foreign tables that were written
   *  inside the markers, or null when the region closes on its own marker. */
  orphanEndMarker: number | null;
  /** The region's text verbatim. */
  text: string;
  /** The bridge path the first `command` value inside the region runs, or null. */
  commandPath: string | null;
  /** The native binary the block runs the bridge with on this platform
   *  (`commandWindows` on Windows, `command` elsewhere), or null for the node
   *  form (and when there is no such line). */
  commandNative: string | null;
}

/** The bridge path and native binary of one hook command line, as
 *  codexHookCommands writes it; null for any other line. */
export function parseCodexHookCommand(command: string): { bridge: string; native: string | null } | null {
  const node = /^node "(.*)"$/s.exec(command);
  if (node) return { bridge: node[1], native: null };
  const native = /^(?:"([^"]+)"|(\S+)) "(.*)"$/s.exec(command);
  const binary = native ? native[1] ?? native[2] : null;
  return native && binary && isCodexNativeBinary(binary) ? { bridge: native[3], native: binary } : null;
}

/** True for a table header the wmux block renders — the only ones it owns. */
function isOwnCodexHooksHeader(line: string): boolean {
  const t = line.trim();
  return CODEX_HOOK_EVENTS.some((event) => t === `[[hooks.${event}]]` || t === `[[hooks.${event}.hooks]]`);
}

/**
 * Locate the wmux-owned hooks region. Returns null when no start marker is
 * present. A start marker WITHOUT an end marker (a hand-pasted block from the
 * pre-marker README flow, or a truncated edit) is returned as
 * `{ unterminated: true }` so callers can refuse to touch it rather than
 * guess at a boundary.
 */
export function findCodexHooksBlock(text: string, platform: NodeJS.Platform = process.platform):
  | CodexHooksBlockRegion
  | { unterminated: true }
  | null {
  const lines = stripBom(text).split(/\r?\n/);
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if (markerLine(CODEX_HOOKS_MANAGED_MARKER, lines[i])) { start = i; break; }
  }
  if (start === -1) return null;
  let end = -1;
  for (let i = start + 1; i < lines.length; i++) {
    if (markerLine(CODEX_HOOKS_MANAGED_END_MARKER, lines[i])) { end = i; break; }
  }
  if (end === -1) return { unterminated: true };
  // Codex rewrites config.toml with toml_edit, which keeps a comment at the
  // end of the document as trailing text. A table Codex adds later (`codex
  // mcp add`, a project trust entry) is therefore written ABOVE our end
  // marker, inside the markers — measured on codex-cli 0.153.4. The owned
  // region ends at the first table header we did not render: that header,
  // the comment/blank lines leading into it, and everything after it up to
  // the end marker belong to someone else. One of our headers AFTER a foreign
  // one means the region is interleaved and cannot be bounded — refuse.
  let ownedEnd = end;
  let orphanEndMarker: number | null = null;
  for (let i = start + 1; i < end; i++) {
    if (!isAnyTableHeader(lines[i]) || isOwnCodexHooksHeader(lines[i])) continue;
    for (let j = i + 1; j < end; j++) {
      if (isOwnCodexHooksHeader(lines[j])) return { unterminated: true };
    }
    let k = i - 1;
    while (k > start && (lines[k].trim() === '' || lines[k].trim().startsWith('#'))) k--;
    ownedEnd = k;
    orphanEndMarker = end;
    break;
  }
  const region = lines.slice(start, ownedEnd + 1);
  const found = { start, end: ownedEnd, orphanEndMarker, text: region.join('\n') };
  // Our own render JSON.stringify's each value, so JSON.parse reverses it
  // exactly (incl. Windows backslash escapes). The first of each key counts.
  const firstValue = (key: string): { found: boolean; value: string | null } => {
    const re = new RegExp(`^\\s*${key}\\s*=\\s*"((?:[^"\\\\]|\\\\.)*)"\\s*$`);
    for (const line of region) {
      const m = line.match(re);
      if (!m) continue;
      try {
        return { found: true, value: JSON.parse(`"${m[1]}"`) as string };
      } catch {
        return { found: true, value: null };
      }
    }
    return { found: false, value: null };
  };
  const command = firstValue('command');
  if (!command.found) return { ...found, commandPath: null, commandNative: null };
  const parsed = command.value === null ? null : parseCodexHookCommand(command.value);
  const windows = firstValue('commandWindows');
  const runs = platform === 'win32' && windows.found
    ? (windows.value === null ? null : parseCodexHookCommand(windows.value)?.native ?? null)
    : parsed?.native ?? null;
  return { ...found, commandPath: parsed?.bridge ?? null, commandNative: runs };
}

/**
 * Return new TOML text with the wmux hooks block written or refreshed.
 * Caller has already decided the file is ours-or-absent (skip-if-foreign and
 * version gating live in registerCodexHooks). Throws ConfigParseError on
 * malformed input, and on an unterminated marker pair — a block we cannot
 * bound is a block we must not rewrite.
 */
export function upsertCodexHooksToml(text: string, bridgeScript: string, native: string | null = null): string {
  return keepingBom(text, (bare) => upsertCodexHooksBare(bare, bridgeScript, native));
}

function upsertCodexHooksBare(text: string, bridgeScript: string, native: string | null): string {
  parseConfig(text, 'toml'); // abort on malformed rather than append to garbage
  const eol = detectEol(text);
  const block = findCodexHooksBlock(text);
  if (block && 'unterminated' in block) {
    throw new ConfigParseError('wmux hooks block is missing its end marker; remove it manually and re-run');
  }
  const renderLines = renderCodexHooksBlockToml(bridgeScript, native).trimEnd().split('\n');
  const original = text.split(/\r?\n/);
  let lines: string[];
  if (block) {
    // Foreign tables Codex wrote inside the markers stay; the end marker left
    // below them is dropped because the fresh render carries its own.
    const tail = original.slice(block.end + 1);
    if (block.orphanEndMarker !== null) tail.splice(block.orphanEndMarker - block.end - 1, 1);
    lines = [...original.slice(0, block.start), ...renderLines, ...tail];
  } else {
    const trimmed = [...original];
    while (trimmed.length && trimmed[trimmed.length - 1].trim() === '') trimmed.pop();
    lines = trimmed.length ? [...trimmed, '', ...renderLines] : [...renderLines];
  }
  while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
  const out = lines.join(eol) + eol;
  parseConfig(out, 'toml'); // never return unparseable TOML
  return out;
}

/**
 * Return new TOML text with the wmux-owned hooks block removed. No-op (returns
 * input) when the region is absent or unterminated — never guesses a boundary.
 */
export function removeCodexHooksToml(text: string): string {
  return keepingBom(text, (bare) => removeCodexHooksBare(bare));
}

function removeCodexHooksBare(text: string): string {
  parseConfig(text, 'toml');
  const block = findCodexHooksBlock(text);
  if (!block || 'unterminated' in block) return text;
  const eol = detectEol(text);
  const lines = text.split(/\r?\n/);
  // Drop an end marker stranded below foreign tables first (higher index, so
  // the region's indices stay valid); the foreign tables themselves stay.
  if (block.orphanEndMarker !== null) lines.splice(block.orphanEndMarker, 1);
  // Swallow at most one blank line immediately above the region so a removal
  // in the middle of a file does not leave a doubled blank gap.
  const start = block.start > 0 && lines[block.start - 1].trim() === ''
    ? block.start - 1
    : block.start;
  lines.splice(start, block.end - start + 1);
  while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
  const out = lines.length ? lines.join(eol) + eol : '';
  if (out) parseConfig(out, 'toml');
  return out;
}

/**
 * True when a codex-cli version string is at or above the hooks floor
 * (0.141.0, bisected — see wmuxHooks.mjs for the measurement). Mirrors
 * `codexSupportsHooks` there; a lockstep test keeps the copies identical.
 * A version it cannot parse is TOO OLD: an unknown build that silently runs
 * no hooks is the failure this gate exists to prevent.
 */
export function codexVersionSupportsHooks(versionOutput: string | null | undefined): boolean {
  const parse = (text: string | null | undefined) => {
    const m = /(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?/.exec(String(text ?? ''));
    return m
      ? { nums: [Number(m[1]), Number(m[2]), Number(m[3])], pre: Boolean(m[4]) }
      : null;
  };
  const found = parse(versionOutput);
  const want = parse('0.141.0');
  if (!found || !want) return false;
  for (let i = 0; i < 3; i++) {
    if (found.nums[i] > want.nums[i]) return true;
    if (found.nums[i] < want.nums[i]) return false;
  }
  // Numerically equal to the floor: a pre-release of it predates it.
  return !found.pre;
}
