// ─── The Hermes bot engine — wmux's own Hermes home and its checks ─────────
//
// A Hermes bot (BotEngine `{kind:'acp', preset:'hermes'}`) runs `hermes acp`
// against a Hermes home wmux owns: `<wmuxDir>/factory/hermes` (R), never the
// owner's own `~/.hermes`. Every Hermes bot shares R's default profile; the
// owner sets its model and sign-in once there (Hermes's own `hermes model`,
// in a terminal tab wmux opens), and wmux never reads its credentials.
//
// wmux writes R's settings with Hermes's own `hermes config set` and reads
// them back with `hermes config get --json` before every agent spawn; a
// setting that does not read back as written refuses the spawn. The tool
// surface is an allowlist (`platform_toolsets.acp`), the disabled list is a
// second layer, and the tools a session really holds are checked before its
// first prompt from each agent process and after its first turn
// (AcpBrainAdapter hermesFirstPromptCheck, hermesToolsCheck).
//
// Before any Hermes process runs in R: the install is a release wmux supports
// (hermesInstall.ts), config.yaml keeps Hermes off the owner's other sign-ins
// (seedHermesHome), and R has its own copy of the install's dependencies,
// built once per install commit (HermesPreparer).
//
// Hermes runs each turn in a detached gateway process (one per home) that
// takes the environment of whatever starts it first. Every Hermes process
// wmux starts gets an allowlisted environment (no API keys, tokens or wmux
// pane identity), and a running gateway in R that wmux did not see start in
// this app run is restarted before a bot attaches. On quit, wmux stops R's
// gateway through Hermes (`gateway stop --yes`), then by its PID once
// gateway_state.json says it is R's.
//
// Readiness (FACTORY_HERMES_READINESS) answers without a model turn: hermes
// found, version in the tested range, settings applied, a model set, and one
// probe session proving Hermes can start an MCP server (the `mcp` extra; a
// standard install has it through `[all]`).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { isExecutableFile } from '../claude/resolveClaudeExecutable';
import { killProcessTree } from '../../daemon/automation/treeKill';
import {
  HERMES_MCP_FIX_COMMAND,
  HERMES_STABLE_COMMAND,
  HERMES_UPDATE_COMMAND,
  HERMES_VERSION_BELOW,
  hermesUpdateTo,
  hermesVersionStatus,
  type HermesReadiness,
} from '../../shared/hermesEngine';
import { HERMES_NOT_READY_LEAD, HERMES_NOT_YET_LEAD } from './engineError';
import { readHermesInstall, type HermesInstall, type HermesInstallRead } from './hermesInstall';
import { parseDocument, isMap, isScalar } from 'yaml';

/** wmux's Hermes home for this data dir. */
export function hermesRoot(wmuxDir: string): string {
  return path.join(wmuxDir, 'factory', 'hermes');
}

// ── the tool surface ────────────────────────────────────────────────────────

/** The toolsets a Hermes bot holds besides its wmux MCP tools. Every bot
 *  shares R's default profile, so each one must keep no state across
 *  sessions:
 *  - `web` (web_search, web_extract; Hermes toolsets.py:76): stateless reads.
 *  - `todo` (todo_list): an in-memory list on the session's own agent, one
 *    per session (Hermes tools/todo_tool.py:1-4, :27-28). */
export const HERMES_ALLOWED_TOOLSETS: readonly string[] = ['web', 'todo'];

/** The second layer: what Hermes would otherwise add to an ACP session.
 *  `session_search` reads other sessions of the profile (another bot's);
 *  `skills` and `memory` keep instructions across sessions; `vision` reads
 *  local image files; `connections` installs MCP servers. */
export const HERMES_DISABLED_TOOLSETS: readonly string[] = [
  'terminal', 'code_execution', 'file', 'browser', 'delegation',
  'connections', 'skills', 'memory', 'vision', 'session_search',
];

/** The tool names the allowed toolsets give (what `/tools` and the agent's
 *  tool calls may name, besides the session's MCP tools). */
export const HERMES_ALLOWED_TOOLS: ReadonlySet<string> = new Set(['web_search', 'web_extract', 'todo_list']);

/** Whether a Hermes bot may hold `name`: an allowed tool, or one of the
 *  session's own MCP servers (Hermes names them `mcp__editor_<server>_<tag>__<tool>`;
 *  the only session server wmux gives is `wmux`). Pure. */
export function hermesToolAllowed(name: string): boolean {
  return HERMES_ALLOWED_TOOLS.has(name) || /^mcp__editor_wmux_[a-z0-9]+__[A-Za-z0-9_]+$/.test(name);
}

// ── the settings wmux writes ────────────────────────────────────────────────

type Unset = { unset: true };
const UNSET: Unset = { unset: true };

export interface HermesSetting {
  key: string;
  /** What `hermes config set <key>` writes, or UNSET for `config unset`. */
  write: string | Unset;
  /** Whether the value `config get --json` resolves (undefined: not set) is right. */
  ok: (value: unknown) => boolean;
}

const emptyish = (v: unknown): boolean =>
  v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0)
  || (typeof v === 'object' && v !== null && !Array.isArray(v) && Object.keys(v).length === 0);
const sameSet = (want: readonly string[]) => (v: unknown): boolean =>
  Array.isArray(v) && v.length === want.length && want.every((w) => v.includes(w));
const yamlList = (xs: readonly string[]): string => `[${xs.join(', ')}]`;

export const HERMES_SETTINGS: readonly HermesSetting[] = [
  { key: 'platform_toolsets.acp', write: yamlList(HERMES_ALLOWED_TOOLSETS), ok: sameSet(HERMES_ALLOWED_TOOLSETS) },
  { key: 'agent.disabled_toolsets', write: yamlList(HERMES_DISABLED_TOOLSETS), ok: sameSet(HERMES_DISABLED_TOOLSETS) },
  // The passive update check writes to ~/.hermes even with HERMES_HOME set.
  { key: 'updates.check', write: 'false', ok: (v) => v === false },
  // MCP tools straight in the tool list, without the tool_search/tool_call bridge.
  { key: 'tools.tool_search.enabled', write: 'off', ok: (v) => v === 'off' || v === false },
  { key: 'approvals.mode', write: 'manual', ok: (v) => v === 'manual' },
  { key: 'approvals.timeout', write: '300', ok: (v) => v === 300 },
  { key: 'gateway.unmanaged_idle_exit_seconds', write: '600', ok: (v) => v === 600 },
  { key: 'security.allow_private_urls', write: 'false', ok: (v) => v === false },
  // Hermes would otherwise use and refresh the sign-ins of the owner's other
  // apps (Claude Code, Codex). Seeded before any Hermes process (seedHermesHome).
  { key: 'auth.adopt_external_logins', write: 'false', ok: (v) => v === false },
  { key: 'security.allow_lazy_installs', write: 'false', ok: (v) => v === false },
  { key: 'context.engine', write: 'compressor', ok: (v) => v === undefined || v === 'compressor' },
  { key: 'mcp_servers', write: UNSET, ok: emptyish },
  { key: 'plugins.enabled', write: UNSET, ok: emptyish },
  { key: 'command_allowlist', write: UNSET, ok: emptyish },
];

/** The settings whose resolved values are wrong. Pure. */
export function hermesSettingsMismatches(values: ReadonlyMap<string, unknown>): string[] {
  return HERMES_SETTINGS.filter((s) => !s.ok(values.get(s.key))).map((s) => s.key);
}

/** What must be in R's config.yaml before any Hermes process reads it:
 *  - the owner's other sign-ins are not used;
 *  - nothing is installed on demand: Hermes would add its default plugins to
 *    R at its first start. What a bot needs is installed once, by
 *    HermesPreparer. */
const SEED: readonly (readonly [string, string])[] = [['auth', 'adopt_external_logins'], ['security', 'allow_lazy_installs']];

/** Make sure R's config.yaml says so (SEED, each `false`). Keeps the rest of
 *  the file. Null when it does, else why no Hermes may run in R. */
export function seedHermesHome(root: string): string | null {
  const file = path.join(root, 'config.yaml');
  try {
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    let text = '';
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    const doc = parseDocument(text);
    const empty = doc.contents === null;
    if (doc.errors.length > 0 || (!empty && !isMap(doc.contents))) return `wmux could not read ${file}; fix it or remove it.`;
    const missing = SEED.filter((key) => empty || doc.getIn(key) !== false);
    if (missing.length === 0) return null;
    for (const [section, key] of missing) {
      const at: unknown = empty ? undefined : doc.get(section, true);
      if (isMap(at) || at === undefined) doc.setIn([section, key], false);
      // A bare `security:` line holds null.
      else if (isScalar(at) && at.value === null) doc.set(section, doc.createNode({ [key]: false }));
      else return `wmux could not read ${file}; fix it or remove it.`;
    }
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, doc.toString(), { mode: 0o600 });
    fs.renameSync(tmp, file);
    return null;
  } catch (err) {
    return `wmux could not write ${file} (${(err as NodeJS.ErrnoException)?.code ?? 'error'}).`;
  }
}

// ── the environment every Hermes process gets ──────────────────────────────

// Upper case: Windows names are matched ignoring case (its PATH is `Path`).
const ENV_ALLOW = new Set(['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'LANG', 'TZ',
  'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATHEXT', 'LOCALAPPDATA', 'APPDATA', 'USERPROFILE',
  'HOMEDRIVE', 'HOMEPATH', 'TEMP', 'TMP', 'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'SYSTEMDRIVE',
  // A managed network's proxy and CA bundle, which Hermes's HTTP clients read.
  'HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'NO_PROXY', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE']);
const PROXY_LOWER = new Set(['https_proxy', 'http_proxy', 'all_proxy', 'no_proxy']);

/** The environment of a Hermes process wmux starts: an allowlist of `base`
 *  (no API keys, tokens or wmux pane identity reach Hermes; its credentials
 *  come from R's own files), `HERMES_HOME=root`, and PATH extended with the
 *  installer's folder (a Finder launch lacks it). Pure. */
export function hermesEnv(root: string, base: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home: string = os.homedir()): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    const allowed = ENV_ALLOW.has(platform === 'win32' ? k.toUpperCase() : k) || PROXY_LOWER.has(k) || k.startsWith('LC_');
    if (typeof v === 'string' && allowed) out[k] = v;
  }
  const sep = platform === 'win32' ? ';' : ':';
  const extra = hermesInstallDirs(base, platform, home);
  const pathKey = platform === 'win32' ? Object.keys(out).find((k) => k.toUpperCase() === 'PATH') ?? 'Path' : 'PATH';
  const parts = (out[pathKey] ?? '').split(sep).filter(Boolean);
  out[pathKey] = [...parts, ...extra.filter((d) => !parts.includes(d))].join(sep);
  out.HERMES_HOME = root;
  out.PYTHONIOENCODING = 'utf-8';
  return out;
}

/** `p` without links, or as given when it does not resolve. */
export function realPath(p: string): string {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return p;
  }
}

/** The environment of wmux's own Hermes home: hermesEnv with HOME and R
 *  spelled without links (Hermes compares paths by spelling), and the lock
 *  Hermes keeps per user moved into R, so R's gateway never holds the one the
 *  owner's gateway wants. */
export function managedHermesEnv(root: string, base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const home = realPath(root);
  const env = hermesEnv(home, base);
  if (env.HOME) env.HOME = realPath(env.HOME);
  env.HERMES_GATEWAY_LOCK_DIR = path.join(home, 'locks');
  return env;
}

/** Hermes's default home (hermes_constants.py): `~/.hermes`, on Windows
 *  `%LOCALAPPDATA%\\hermes`. */
export function defaultHermesHome(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home: string = os.homedir()): string {
  return platform === 'win32' ? path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'hermes') : path.join(home, '.hermes');
}

/** Where the official installer publishes `hermes`: `~/.local/bin`
 *  (setup-hermes.sh:216), on Windows `%LOCALAPPDATA%\hermes\bin` (:218; it
 *  follows the installing shell's HERMES_HOME, which wmux cannot know). Pure. */
export function hermesInstallDirs(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, home: string): string[] {
  if (platform === 'win32') {
    const base = env.LOCALAPPDATA || path.win32.join(home, 'AppData', 'Local');
    return [path.win32.join(base, 'hermes', 'bin')];
  }
  return [path.posix.join(home, '.local', 'bin')];
}

/** The `hermes` executable: the first on PATH, else in the installer's
 *  folder. */
export function resolveHermesExecutable(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = os.homedir(),
  isExec: (p: string) => boolean = isExecutableFile,
): string | null {
  const p = platform === 'win32' ? path.win32 : path.posix;
  const sep = platform === 'win32' ? ';' : ':';
  const dirs = [...(env.PATH ?? env.Path ?? '').split(sep).filter((d) => d && p.isAbsolute(d)), ...hermesInstallDirs(env, platform, home)];
  // Windows: the installer publishes hermes.exe (Hermes hermes_cli/_launchers.py:248-306); its
  // .cmd fallback (:339) cannot be started without a shell.
  const exts = platform === 'win32' ? ['.exe'] : [''];
  for (const d of dirs) {
    for (const ext of exts) {
      const c = p.join(d, `hermes${ext}`);
      try {
        if (isExec(c)) return c;
      } catch {
        /* keep scanning */
      }
    }
  }
  return null;
}

// ── running hermes ──────────────────────────────────────────────────────────

export interface HermesRunResult { code: number; stdout: string; stderr: string }

export type HermesRun = (exe: string, args: string[], opts: { env: Record<string, string>; timeoutMs: number }) => Promise<HermesRunResult>;

/** Run `hermes <args>` to completion (bounded). Never throws. */
export const runHermes: HermesRun = (exe, args, opts) => new Promise((resolve) => {
  // An install runs through child processes that outlive the one started
  // here: at the limit its whole tree goes, and with it Hermes's install lock.
  const install = args[0] === 'pm';
  const child = execFile(exe, args, { env: opts.env, timeout: install ? 0 : opts.timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024, cwd: opts.env.HERMES_HOME },
    (err, stdout, stderr) => {
      clearTimeout(limit);
      const code = err ? (typeof (err as NodeJS.ErrnoException & { code?: unknown }).code === 'number' ? (err as unknown as { code: number }).code : 1) : 0;
      resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
  const limit = !install ? undefined : setTimeout(() => {
    void (async () => {
      if (child.pid && child.exitCode === null && child.signalCode === null) await killProcessTree(child.pid);
      // A process that is no longer below it may still hold the output open.
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve({ code: 1, stdout: '', stderr: `not done after ${Math.round(opts.timeoutMs / 60_000)} min` });
    })();
  }, opts.timeoutMs);
});

/** The resolved value of `key` in R (undefined: not set). Throws when Hermes
 *  could not answer. */
export async function hermesConfigGet(run: HermesRun, exe: string, env: Record<string, string>, key: string): Promise<unknown> {
  const r = await run(exe, ['config', 'get', '--json', key], { env, timeoutMs: 20_000 });
  if (r.code !== 0) {
    if (/config key not set/i.test(r.stdout + r.stderr)) return undefined;
    throw new Error(`hermes config get ${key} failed`);
  }
  const text = r.stdout.trim();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`hermes config get ${key}: unreadable answer`);
  }
}

/** Read every wmux setting of R (in parallel); write the wrong ones and read
 *  them again. Resolves the keys still wrong ([] when all read back). */
export async function applyHermesSettings(run: HermesRun, exe: string, env: Record<string, string>): Promise<string[]> {
  const read = async (): Promise<Map<string, unknown>> => new Map(await Promise.all(
    HERMES_SETTINGS.map(async (s) => [s.key, await hermesConfigGet(run, exe, env, s.key)] as const)));
  const wrong = hermesSettingsMismatches(await read());
  if (wrong.length === 0) return [];
  for (const key of wrong) {
    const s = HERMES_SETTINGS.find((x) => x.key === key) as HermesSetting;
    const args = typeof s.write === 'string' ? ['config', 'set', key, s.write] : ['config', 'unset', key];
    await run(exe, args, { env, timeoutMs: 20_000 });
  }
  return hermesSettingsMismatches(await read());
}

/** Whether R has a model set (Hermes's `model` block, or a bare model id). Pure. */
export function hermesHasModel(model: unknown): boolean {
  if (typeof model === 'string') return model.trim().length > 0;
  if (model && typeof model === 'object') {
    const m = model as Record<string, unknown>;
    const id = m.default ?? m.model;
    return typeof id === 'string' && id.trim().length > 0;
  }
  return false;
}

// ── preparing R ─────────────────────────────────────────────────────────────

/** Hermes keeps a checkout's dependencies once per home, so R needs its own
 *  copy, built once per install commit. */
/** What every bot needs. Web search without a key needs no package more. */
export const HERMES_EXTRAS_NEEDED: readonly string[] = ['acp', 'mcp'];
/** What Hermes would install when it is first used, which R does not allow:
 *  the model providers that need a package (agent/*_adapter.py) and the web
 *  search services that do when they have a key (plugins/web). All of them,
 *  since the setup asks for the provider only later and each further build is
 *  another full copy; in a step of their own, so that one that cannot be
 *  downloaded keeps no bot from running. */
export const HERMES_EXTRAS_OPTIONAL: readonly string[] = ['anthropic', 'bedrock', 'vertex', 'azure-identity', 'exa', 'firecrawl', 'parallel-web', 'ddgs'];
const prepareArgs = (extras: readonly string[]): string[] => ['pm', 'install', ...extras.flatMap((e) => ['--extra', e])];
/** A first build downloads Python packages. */
export const HERMES_PREPARE_TIMEOUT_MS = 30 * 60_000;
/** Another Hermes process holds the install lock: ask again soon. */
const PREPARE_BUSY_RETRY_MS = 15_000;
/** No try is started with less time than this left. */
const PREPARE_MIN_MS = 60_000;
/** After a build that failed. */
export const HERMES_PREPARE_RETRY_MS = 5 * 60_000;
/** After the optional packages failed (bots run without them meanwhile). */
export const HERMES_OPTIONAL_RETRY_MS = 30 * 60_000;
/** The optional step is cut off here, since bots wait for it. What it
 *  downloaded is kept for the next try. */
export const HERMES_OPTIONAL_TIMEOUT_MS = 5 * 60_000;
const PREPARED_FILE = '.wmux-prepared.json';
const HERMES_INSTALL_BUSY = /another Hermes process is installing|update is still running/i;
/** A failure that is not a package's: another install, or the time limit. */
const PREPARE_NOT_A_PACKAGE = new RegExp(`${HERMES_INSTALL_BUSY.source}|^not done after`, 'i');

const factsFile = (root: string, install: HermesInstall): string => path.join(root, 'installs', install.key, 'facts.json');

/** What PREPARED_FILE says R holds for `install` at its commit, or null. */
function preparedExtras(root: string, install: HermesInstall): string[] | null {
  try {
    const done = JSON.parse(fs.readFileSync(path.join(root, PREPARED_FILE), 'utf8')) as { checkout?: unknown; commit?: unknown; extras?: unknown };
    if (done.checkout !== install.checkout || done.commit !== install.commit || !fs.existsSync(factsFile(root, install))) return null;
    const extras = typeof done.extras === 'string' ? done.extras.split(' ') : [];
    return HERMES_EXTRAS_NEEDED.every((e) => extras.includes(e)) ? extras : null;
  } catch {
    return null;
  }
}

/** Whether R holds what every bot needs of `install` at its commit. */
export function hermesPrepared(root: string, install: HermesInstall): boolean {
  return preparedExtras(root, install) !== null;
}

/** The folder under `environments/` R's facts.json selects; null when it does
 *  not name a copy there. */
function selectedCopy(root: string, install: HermesInstall): string | null {
  try {
    const venv = (JSON.parse(fs.readFileSync(factsFile(root, install), 'utf8')) as { packages?: { venv?: { environment?: unknown } } }).packages?.venv;
    if (typeof venv?.environment !== 'string') return null;
    const rel = path.relative(fs.realpathSync.native(path.join(root, 'installs', install.key, 'environments')), fs.realpathSync.native(venv.environment)).split(path.sep);
    return COPY_NAME.test(rel[0]) && fs.statSync(venv.environment).isDirectory() ? rel[0] : null;
  } catch {
    return null;
  }
}

/** A copy's folder name (Hermes pm/packages.py: uuid4().hex). */
const COPY_NAME = /^[0-9a-f]{32}$/;

/** The extras facts.json records ([] when it cannot be read). */
function recordedExtras(facts: string): string[] {
  try {
    const extras = (JSON.parse(fs.readFileSync(facts, 'utf8')) as { packages?: { venv?: { extras?: unknown } } }).packages?.venv?.extras;
    return Array.isArray(extras) ? extras.filter((e): e is string => typeof e === 'string') : [];
  } catch {
    return [];
  }
}

/** How long after a process last started from a copy, and after a copy was
 *  made, it may still be in use or being built. Hermes's own cleanup waits a
 *  day as well (runtime_state.py collect_generations). */
const COPY_LEASE_MS = 24 * 60 * 60_000;
const COPY_BUILD_MS = 60 * 60_000;

/** The copies of Hermes's dependencies in R that nothing uses any more: every
 *  `hermes pm install` builds a new one, and Hermes removes old ones only in
 *  steps wmux does not run. For when no agent and no gateway of R runs. Only
 *  real folders directly under R's own `installs/<key>/environments` that
 *  facts.json does not name; none when anything is not as expected, or when R
 *  could be the owner's own Hermes home. Left for later: a copy a process
 *  started from in the last day (its lease file), such as a setup tab, and one
 *  made in the last hour, unless it is one of `built`, wmux's own finished ones. Of those
 *  whose build never finished the newest stays a day: Hermes builds one at a
 *  time, so only that one can still be at it. A lease counts by its
 *  file's age: whether its lock is still held needs a lock call Node does not
 *  have, so a copy a process has run on for over a day without a new lease can
 *  be removed under it. */
export function oldHermesCopies(root: string, install: HermesInstall, built: ReadonlySet<string> = new Set(), now = Date.now(), ownerHome = defaultHermesHome()): string[] {
  try {
    const home = fs.realpathSync.native(root);
    for (const owner of [ownerHome, install.recordHome].filter(Boolean).map(realPath)) if (home === owner || home.startsWith(owner + path.sep)) return [];
    if (!/^[0-9a-f]{16}$/.test(install.key)) return [];
    const state = path.join(home, 'installs', install.key);
    const dir = path.join(state, 'environments');
    // No link on the way there.
    if (fs.realpathSync.native(dir) !== dir || !selectedCopy(home, install)) return [];
    const facts = fs.readFileSync(factsFile(home, install), 'utf8');
    const entries = (d: string): string[] => {
      try {
        return fs.readdirSync(d);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw err;
      }
    };
    const leased = (name: string): boolean => [path.join(state, 'leases', 'environments', name), path.join(dir, name, '.leases')]
      .some((d) => entries(d).some((f) => (fs.lstatSync(path.join(d, f), { throwIfNoEntry: false })?.mtimeMs ?? 0) > now - COPY_LEASE_MS));
    const made = (name: string): number => {
      const st = fs.lstatSync(path.join(dir, name));
      return Math.max(st.mtimeMs, st.birthtimeMs);
    };
    const unfinished = entries(dir).filter((name) => COPY_NAME.test(name) && fs.existsSync(path.join(dir, name, '.build-incomplete')));
    const newest = unfinished.reduce<string | null>((a, b) => (a === null || made(b) > made(a) ? b : a), null);
    return entries(dir).filter((name) => {
      const full = path.join(dir, name);
      if (!COPY_NAME.test(name) || facts.includes(name)) return false;
      const st = fs.lstatSync(full);
      if (!st.isDirectory() || fs.realpathSync.native(full) !== full) return false;
      return !leased(name) && (built.has(name) || made(name) < now - (name === newest ? COPY_LEASE_MS : COPY_BUILD_MS));
    }).map((name) => path.join(dir, name));
  } catch {
    return [];
  }
}

export type HermesPreparation =
  /** `optional`: the optional packages could not be added; tried again later. */
  | { state: 'ready'; optional?: 'failed' }
  | { state: 'preparing'; done: Promise<void> }
  /** An install is due, and a bot is in a turn. */
  | { state: 'waiting' }
  | { state: 'failed'; detail: string; retryInMs: number };

interface BuildFailure { commit: string; detail: string; until: number }

/** Builds R's copy of Hermes's dependencies: first what every bot needs, then
 *  the optional packages, without which bots run too when that step fails.
 *  Every Hermes process that starts during an install waits for it (Hermes's
 *  install lock), so bots start after both steps, and a failed optional step
 *  is tried again only when the host says so (retryOptional). One process at a time, not waited on
 *  by readiness. A build cut short (wmux quit) is asked for again on the next
 *  start; Hermes's own lock makes that one wait for the first. */
export class HermesPreparer {
  private building: Promise<void> | null = null;
  private failure: BuildFailure | null = null;
  /** The commit whose optional packages could not be added. */
  private optionalFailed: string | null = null;
  /** When the optional packages were added in this run (ms; 0: they were not):
   *  a gateway started before does not see them. */
  optionalAt = 0;
  /** The copies installed in this run (their folders' names). */
  readonly built = new Set<string>();

  constructor(private readonly run: HermesRun, private readonly opts: { now?: () => number; sleep?: (ms: number) => Promise<void>; /** An install starts: every Hermes that starts now waits for it. */
    onStart?: () => void; onOptionalFailed?: (detail: string) => void } = {}) {}

  /** Whether an install runs now. */
  get busy(): boolean {
    return this.building !== null;
  }

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  /** Let the next `ensure` try the optional packages again. For when no Hermes
   *  process of a bot or a check runs or is about to. */
  retryOptional(): void {
    this.optionalFailed = null;
  }

  ensure(root: string, install: HermesInstall, exe: string, env: Record<string, string>, mayInstall = true): HermesPreparation {
    if (this.building) return { state: 'preparing', done: this.building };
    const has = preparedExtras(root, install);
    if (has) {
      if (HERMES_EXTRAS_OPTIONAL.every((e) => has.includes(e))) return { state: 'ready' };
      if (this.optionalFailed === install.commit) return { state: 'ready', optional: 'failed' };
    } else if (this.failure && this.failure.commit === install.commit && this.failure.until > this.now()) {
      return { state: 'failed', detail: this.failure.detail, retryInMs: this.failure.until - this.now() };
    }
    if (!mayInstall) return { state: 'waiting' };
    this.opts.onStart?.();
    const done = this.steps(root, install, exe, env, has !== null).finally(() => {
      this.building = null;
    });
    this.building = done;
    return { state: 'preparing', done };
  }

  private async steps(root: string, install: HermesInstall, exe: string, env: Record<string, string>, hasNeeded: boolean): Promise<void> {
    if (!hasNeeded) {
      const detail = await this.needed(root, install, exe, env);
      this.failure = detail === null ? null : { commit: install.commit, detail, until: this.now() + HERMES_PREPARE_RETRY_MS };
      if (detail !== null) return;
    }
    const detail = await this.build(root, install, exe, env, [...HERMES_EXTRAS_NEEDED, ...HERMES_EXTRAS_OPTIONAL], HERMES_OPTIONAL_TIMEOUT_MS);
    this.optionalFailed = detail === null ? null : install.commit;
    if (detail === null) this.optionalAt = this.now();
    else this.opts.onOptionalFailed?.(detail);
  }

  /** What every bot needs. Hermes adds the extras recorded in R's facts.json
   *  to each install, so after a release that had the optional ones a package
   *  that cannot be downloaded fails this step too: then once more without
   *  that record, which is put back when this fails as well. */
  private async needed(root: string, install: HermesInstall, exe: string, env: Record<string, string>): Promise<string | null> {
    const facts = factsFile(root, install);
    const aside = `${facts}.wmux-aside`;
    // The record as it was, unless an install (this one, or the owner's) has
    // written one since that names a finished copy.
    const putBack = (): void => {
      if (!fs.existsSync(aside)) return;
      if (selectedCopy(root, install)) fs.rmSync(aside, { force: true });
      else fs.renameSync(aside, facts);
    };
    const run = (): Promise<string | null> => this.build(root, install, exe, env, HERMES_EXTRAS_NEEDED, HERMES_PREPARE_TIMEOUT_MS);
    try {
      // Set aside by a run that was cut short.
      putBack();
      const detail = await run();
      if (detail === null || PREPARE_NOT_A_PACKAGE.test(detail) || !recordedExtras(facts).some((e) => HERMES_EXTRAS_OPTIONAL.includes(e))) return detail;
      fs.renameSync(facts, aside);
      try {
        return await run();
      } finally {
        putBack();
      }
    } catch (err) {
      return `could not set facts.json aside (${(err as NodeJS.ErrnoException)?.code ?? 'error'})`;
    }
  }

  /** One `hermes pm install` of `extras`, noted in PREPARED_FILE: null, or why
   *  it failed. `limitMs` is for all of it, the waits for another install
   *  included. */
  private async build(root: string, install: HermesInstall, exe: string, env: Record<string, string>, extras: readonly string[], limitMs: number): Promise<string | null> {
    const sleep = this.opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const until = this.now() + limitMs;
    for (;;) {
      const r = await this.run(exe, prepareArgs(extras), { env, timeoutMs: Math.max(until - this.now(), PREPARE_MIN_MS) });
      if (r.code === 0 && fs.existsSync(factsFile(root, install))) {
        try {
          fs.writeFileSync(path.join(root, PREPARED_FILE), `${JSON.stringify({ checkout: install.checkout, commit: install.commit, extras: extras.join(' ') })}\n`, { mode: 0o600 });
          const name = selectedCopy(root, install);
          if (name) this.built.add(name);
          return null;
        } catch (err) {
          return `could not write ${PREPARED_FILE} (${(err as NodeJS.ErrnoException)?.code ?? 'error'})`;
        }
      }
      const out = `${r.stdout}\n${r.stderr}`;
      // Another Hermes process is at it (pm/install.py, hermes_cli/venv_sync.py): not a failure.
      if (HERMES_INSTALL_BUSY.test(out) && this.now() + PREPARE_BUSY_RETRY_MS + PREPARE_MIN_MS <= until) {
        await sleep(PREPARE_BUSY_RETRY_MS);
        continue;
      }
      return out.split('\n').map((l) => l.trim()).filter(Boolean).pop()?.slice(0, 200) ?? `exit ${r.code}`;
    }
  }
}

/** What a file manager leaves in a folder it showed. */
const FOLDER_NOTES = new Set(['.ds_store', 'thumbs.db', 'desktop.ini']);

/** Whether `dir` is empty (but for FOLDER_NOTES) or missing. */
function isEmptyDir(dir: string): boolean {
  try {
    return fs.readdirSync(dir).every((n) => FOLDER_NOTES.has(n.toLowerCase()));
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

/** The install, version and preparation checks every use of R's Hermes
 *  passes first; only the build itself runs Hermes. */
export type HermesGate =
  | { ok: true; install: HermesInstall; optional?: 'failed' }
  /** `waiting`: an install is due, and a bot is in a turn. */
  | { ok: false; readiness: HermesReadiness; waiting?: true };

export function hermesGate(deps: {
  root: string;
  exe: string | null;
  env: Record<string, string>;
  preparer: HermesPreparer;
  /** False while a bot is in a turn: no install starts then. */
  mayInstall?: boolean;
  read?: (exe: string) => HermesInstallRead;
}): HermesGate {
  const no = (readiness: HermesReadiness): HermesGate => ({ ok: false, readiness });
  if (!deps.exe) return no(notReady('not-installed', 'Hermes is not installed (no hermes executable found).'));
  const r = (deps.read ?? ((exe) => readHermesInstall(exe, realPath(defaultHermesHome()))))(deps.exe);
  if (!r.ok) {
    if (r.why === 'unreadable') {
      return no(r.version && hermesVersionStatus(r.version) === 'outdated'
        ? notReady('outdated', `Hermes ${r.version} is older than ${hermesUpdateTo(r.version)}.`, r.version)
        : { ...notReady('no-release', r.message), command: HERMES_UPDATE_COMMAND });
    }
    const command = r.why === 'main-branch' ? HERMES_STABLE_COMMAND : r.why === 'install-unclear' ? HERMES_UPDATE_COMMAND : undefined;
    return no({ ...notReady(r.why, r.message, r.version), ...(command ? { command } : {}) });
  }
  const { version } = r.install;
  const status = hermesVersionStatus(version);
  if (status === 'outdated') return no(notReady('outdated', `Hermes ${version} is older than ${hermesUpdateTo(version)}.`, version));
  if (status === 'unsupported') return no(notReady('unsupported', `Hermes ${version} is newer than the versions wmux was tested with (below ${HERMES_VERSION_BELOW}).`, version));
  const unseeded = seedHermesHome(deps.root);
  if (unseeded) return no(notReady('unknown', unseeded, version));
  const plugins = path.join(deps.root, 'plugins');
  if (!isEmptyDir(plugins)) return no({ ...notReady('plugins', `wmux's Hermes home holds plugins in ${plugins}.`, version), place: plugins });
  const prep = deps.preparer.ensure(realPath(deps.root), r.install, deps.exe, deps.env, deps.mayInstall);
  if (prep.state === 'waiting') return { ...no(notReady('updating', 'Another Hermes bot is finishing its turn before wmux prepares its copy of Hermes.', version)), waiting: true } as HermesGate;
  if (prep.state === 'preparing') {
    return no({ ...notReady('preparing', `wmux is preparing its own copy of what Hermes needs in ${deps.root}.`, version), place: deps.root });
  }
  if (prep.state === 'failed') {
    return no(notReady('prepare-failed', `wmux could not prepare its copy of Hermes (${prep.detail}). It tries again in ${Math.max(1, Math.ceil(prep.retryInMs / 60_000))} min.`, version));
  }
  return { ok: true, install: r.install, ...(prep.optional ? { optional: prep.optional } : {}) };
}

// ── the gateway ─────────────────────────────────────────────────────────────

export interface HermesGatewayState {
  pid: number;
  argv: string[];
  hermesHome: string;
  platforms: Record<string, unknown>;
  /** The profiles it serves, when it serves more than its own home. */
  servedProfiles?: string[];
  /** Hermes's start record of the gateway process (gateway/status.py:472-504): on
   *  macOS and Windows its creation time in centiseconds since the epoch, on Linux
   *  its start in clock ticks since boot (/proc/<pid>/stat field 22). */
  startTime?: number;
  /** When the file was last written (ms). */
  writtenAt: number;
  /** The commit the gateway runs (gateway/status.py `code_sha`). */
  codeSha?: string;
}

/** R's gateway_state.json, when it names a gateway. */
export function readHermesGatewayState(root: string): HermesGatewayState | null {
  try {
    const file = path.join(root, 'gateway_state.json');
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    const pid = raw.pid;
    if (!Number.isSafeInteger(pid) || (pid as number) <= 0) return null;
    return {
      pid: pid as number,
      ...(Number.isSafeInteger(raw.start_time) && (raw.start_time as number) > 0 ? { startTime: raw.start_time as number } : {}),
      writtenAt: fs.statSync(file).mtimeMs,
      ...(typeof raw.code_sha === 'string' && raw.code_sha ? { codeSha: raw.code_sha } : {}),
      argv: Array.isArray(raw.argv) ? raw.argv.filter((a): a is string => typeof a === 'string') : [],
      hermesHome: typeof raw.hermes_home === 'string' ? raw.hermes_home : '',
      ...(Array.isArray(raw.served_profiles) ? { servedProfiles: raw.served_profiles.filter((p): p is string => typeof p === 'string') } : {}),
      platforms: raw.platforms && typeof raw.platforms === 'object' && !Array.isArray(raw.platforms) ? raw.platforms as Record<string, unknown> : {},
    };
  } catch {
    return null;
  }
}

/** Whether `root` has a gateway_state.json that cannot be read: a gateway may
 *  be running there, and nothing says how. */
export function hermesGatewayStateUnreadable(root: string): boolean {
  let text: string;
  try {
    text = fs.readFileSync(path.join(root, 'gateway_state.json'), 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code !== 'ENOENT' && code !== 'ENOTDIR';
  }
  try {
    const raw: unknown = JSON.parse(text);
    return !raw || typeof raw !== 'object' || Array.isArray(raw);
  } catch {
    return true;
  }
}

const samePath = (a: string, b: string): boolean => {
  try {
    return fs.realpathSync(a) === fs.realpathSync(b);
  } catch {
    return path.resolve(a) === path.resolve(b);
  }
};

/** Whether `state` is a gateway of R that a viewer started (`gateway run
 *  --idle-exit`, Hermes's own auto-start). Pure over its inputs. */
export function isHermesGatewayOf(root: string, state: HermesGatewayState, same: (a: string, b: string) => boolean = samePath): boolean {
  return same(state.hermesHome, root) && state.argv.includes('gateway') && state.argv.includes('run');
}

/** A running process as the OS reports it: its command line, its
 *  HERMES_HOME when the OS lets wmux read its environment (not Windows), and
 *  when it was created: `createdAt` (ms since the epoch; macOS, Windows) or
 *  `startTicks` (Linux, the unit Hermes records there). */
export interface LiveProcess { command: string; hermesHome?: string; createdAt?: number; startTicks?: number }
export type ProcessInfo = (pid: number) => Promise<LiveProcess | null>;

const execText = (file: string, args: string[]): Promise<string | null> => new Promise((resolve) => {
  execFile(file, args, { timeout: 5_000, windowsHide: true, maxBuffer: 1024 * 1024 }, (err, stdout) => resolve(err ? null : String(stdout)));
});

/** The live process `pid`, or null when it is gone or cannot be read. */
export const processInfo: ProcessInfo = async (pid) => {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  if (process.platform === 'win32') {
    const powershell = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    // Line 1: creation time (ms since the epoch); the rest: the command line.
    const script = `$p = Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}'; if ($p) { ([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds(); $p.CommandLine }`;
    const ps = await execText(powershell, ['-NoProfile', '-NonInteractive', '-Command', script]);
    if (ps !== null) return parseWindowsProcess(ps);
    const wmic = await execText('wmic', ['process', 'where', `ProcessId=${pid}`, 'get', 'CommandLine,CreationDate', '/value']);
    return wmic === null ? null : parseWmicProcess(wmic);
  }
  if (process.platform === 'linux') {
    try {
      const command = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').join(' ').trim();
      if (!command) return null;
      // Field 22, counted after the parenthesised name (which may hold spaces).
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const ticks = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]);
      let home: string | undefined;
      try {
        home = fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').find((e) => e.startsWith('HERMES_HOME='))?.slice('HERMES_HOME='.length);
      } catch {
        home = undefined;
      }
      return { command, ...(home !== undefined ? { hermesHome: home } : {}), ...(Number.isSafeInteger(ticks) ? { startTicks: ticks } : {}) };
    } catch {
      return null;
    }
  }
  const command = (await execText('ps', ['-ww', '-o', 'command=', '-p', String(pid)]))?.trim();
  if (!command) return null;
  // macOS appends a same-user process's environment after its command.
  const withEnv = (await execText('ps', ['-E', '-ww', '-o', 'command=', '-p', String(pid)]))?.trim() ?? '';
  const env = withEnv.startsWith(command) ? withEnv.slice(command.length) : '';
  const m = /(?:^|\s)HERMES_HOME=(.*?)(?=\s[A-Za-z_][A-Za-z0-9_]*=|$)/.exec(env);
  const started = Date.parse((await execText('ps', ['-o', 'lstart=', '-p', String(pid)]))?.trim() ?? '');
  return { command, ...(m ? { hermesHome: m[1] } : {}), ...(Number.isFinite(started) ? { createdAt: started } : {}) };
};

/** PowerShell's answer: the creation time (ms) on its first line, the command line after. Pure. */
export function parseWindowsProcess(out: string): LiveProcess | null {
  const [first, ...rest] = out.replace(/\r/g, '').split('\n');
  const command = rest.join(' ').trim();
  const createdAt = Number(first.trim());
  return command ? { command, ...(Number.isSafeInteger(createdAt) && createdAt > 0 ? { createdAt } : {}) } : null;
}

/** wmic's `/value` answer: CommandLine= and CreationDate=yyyymmddHHMMSS.ffffff±UUU (minutes from UTC). Pure. */
export function parseWmicProcess(out: string): LiveProcess | null {
  const command = /^\s*CommandLine=(.*)$/m.exec(out)?.[1]?.trim() ?? '';
  const d = /^\s*CreationDate=(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})\.(\d{3})\d*([+-]\d+)/m.exec(out);
  const createdAt = d ? Date.UTC(+d[1], +d[2] - 1, +d[3], +d[4], +d[5], +d[6], +d[7]) - Number(d[8]) * 60_000 : NaN;
  return command ? { command, ...(Number.isFinite(createdAt) ? { createdAt } : {}) } : null;
}

/** How much later than the gateway's start record a genuine gateway process
 *  may read as created (clock and rounding slack). */
const CREATED_SLACK_MS = 2_000;

/** Whether the live process is the gateway `state` names in R: its command
 *  line runs `hermes_cli … gateway run`, and its HERMES_HOME is R. Where that
 *  cannot be read (Windows, or an unreadable environment), the process must
 *  instead be no newer than the state's start record (Hermes's start time,
 *  else the file's last write): a PID reused after the gateway died fails
 *  this. Unknown creation time: not the gateway. Pure. */
export function liveGatewayOf(
  root: string,
  live: LiveProcess | null,
  state: Pick<HermesGatewayState, 'startTime' | 'writtenAt'>,
  same: (a: string, b: string) => boolean = samePath,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!live || !/hermes_cli/.test(live.command) || !/\bgateway\s+run\b/.test(live.command)) return false;
  if (live.hermesHome !== undefined) return same(live.hermesHome, root);
  if (platform === 'linux') {
    // Hermes records Linux start ticks: the same process has the same value.
    return live.startTicks !== undefined && state.startTime !== undefined && live.startTicks === state.startTime;
  }
  if (live.createdAt === undefined) return false;
  const recorded = state.startTime !== undefined ? state.startTime * 10 : state.writtenAt;
  return live.createdAt <= recorded + CREATED_SLACK_MS;
}

/** Whether `live`, the process of a gateway's PID, may still be that gateway:
 *  it could not be read, or it is a gateway whose home and start time cannot
 *  be told. Another program that got the PID since is not. Pure. */
export function mayBeGateway(live: LiveProcess | null, state: Pick<HermesGatewayState, 'startTime'>, platform: NodeJS.Platform = process.platform): boolean {
  if (!live) return true;
  if (!/hermes_cli/.test(live.command) || !/\bgateway\s+run\b/.test(live.command) || live.hermesHome !== undefined) return false;
  return platform === 'linux' ? live.startTicks === undefined || state.startTime === undefined : live.createdAt === undefined;
}

// ── the probe: can Hermes start an MCP server? ──────────────────────────────

/** A minimal MCP server (stdio) run on wmux's own binary in Node mode: it
 *  marks that it started (the file named in argv[1]) and answers the
 *  handshake with no tools. Hermes starts it only when its `mcp` extra is
 *  installed. */
const PROBE_MCP_SCRIPT = [
  "const fs=require('fs');try{fs.writeFileSync(process.argv[1],'1',{flag:'wx',mode:0o600})}catch(e){}",
  "let b='';process.stdin.on('data',d=>{b+=d;let i;while((i=b.indexOf('\\n'))>=0){const l=b.slice(0,i);b=b.slice(i+1);let m;try{m=JSON.parse(l)}catch(e){continue}",
  "if(m==null||m.id===undefined)continue;const r=m.method==='initialize'?{protocolVersion:(m.params&&m.params.protocolVersion)||'2025-06-18',capabilities:{tools:{}},serverInfo:{name:'wmux-probe',version:'1'}}:m.method==='tools/list'?{tools:[]}:null;",
  "process.stdout.write(JSON.stringify(r?{jsonrpc:'2.0',id:m.id,result:r}:{jsonrpc:'2.0',id:m.id,error:{code:-32601,message:'none'}})+'\\n')}});",
  "process.stdin.on('end',()=>process.exit(0));",
].join('');

export type HermesProbeResult = { ok: true } | { ok: false; reason: 'mcp-missing' | 'failed'; detail: string };

/** One ACP session in R with the probe MCP server, no prompt: proves Hermes
 *  starts an MCP server for a session. */
export async function probeHermesMcp(exe: string, env: Record<string, string>, opts: { execPath?: string; timeoutMs?: number; onSessionStarted?: () => void } = {}): Promise<HermesProbeResult> {
  const root = env.HERMES_HOME;
  const marker = path.join(root, `.wmux-probe-${process.pid}-${Date.now()}`);
  const child = spawn(exe, ['acp'], { env, cwd: root, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  const decoder = new StringDecoder('utf8');
  let buf = '';
  const waiting = new Map<number, (m: Record<string, unknown>) => void>();
  child.stdout.on('data', (d: Buffer) => {
    buf += decoder.write(d);
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (typeof msg.id === 'number' && waiting.has(msg.id) && ('result' in msg || 'error' in msg)) {
        waiting.get(msg.id)?.(msg);
        waiting.delete(msg.id);
      } else if (msg.id !== undefined && typeof msg.method === 'string') {
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'not supported' } })}\n`);
      }
    }
  });
  let nextId = 1;
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const call = (method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> => new Promise((resolve) => {
    const id = nextId++;
    const timer = setTimeout(() => { waiting.delete(id); resolve({ error: { message: `${method} timed out` } }); }, timeoutMs);
    waiting.set(id, (m) => { clearTimeout(timer); resolve(m); });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  const failWaiting = (message: string): void => {
    for (const [, w] of waiting) w({ error: { message } });
    waiting.clear();
  };
  // A write to an agent that already exited is not an error of main's.
  child.stdin.on('error', () => undefined);
  child.once('error', () => failWaiting('hermes did not start'));
  child.once('exit', () => failWaiting('hermes exited'));
  try {
    const init = await call('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } } });
    if (init.error) return { ok: false, reason: 'failed', detail: 'ACP initialize failed' };
    const created = await call('session/new', {
      cwd: root,
      mcpServers: [{ name: 'wmuxprobe', command: opts.execPath ?? process.execPath, args: ['-e', PROBE_MCP_SCRIPT, marker], env: [{ name: 'ELECTRON_RUN_AS_NODE', value: '1' }] }],
    });
    if (created.error) return { ok: false, reason: 'failed', detail: 'ACP session/new failed' };
    opts.onSessionStarted?.();
    // Hermes discovers a session's servers inside session/new; allow a beat
    // for a slow spawn.
    for (let i = 0; i < 20 && !fs.existsSync(marker); i++) await new Promise((r) => setTimeout(r, 250));
    return fs.existsSync(marker)
      ? { ok: true }
      : { ok: false, reason: 'mcp-missing', detail: `Hermes did not start an MCP server; add its MCP support with \`${HERMES_MCP_FIX_COMMAND}\`` };
  } finally {
    try {
      child.stdin.end();
    } catch {
      /* gone */
    }
    await Promise.race([exited, new Promise((r) => setTimeout(r, 5_000))]);
    if (child.exitCode === null) child.kill();
    try {
      fs.unlinkSync(marker);
    } catch {
      /* never written */
    }
  }
}

// ── readiness ───────────────────────────────────────────────────────────────

export interface HermesReadinessDeps {
  root: string;
  exe: string;
  /** The version hermesGate read from the install's files. Never `hermes
   *  --version`, whose update check fetches in that install. */
  version: string;
  run: HermesRun;
  env: Record<string, string>;
  /** The probe (default probeHermesMcp); `null` result: skipped. */
  probe: (exe: string, env: Record<string, string>) => Promise<HermesProbeResult>;
  platform?: NodeJS.Platform;
  /** The mtime of the executable, for the probe cache. */
  stamp?: (exe: string) => string;
}

const probeCache = new Map<string, HermesProbeResult>();

/** Forget the probe results (tests; a Fix that changed the install). */
export function clearHermesProbeCache(): void {
  probeCache.clear();
}

function notReady(reason: NonNullable<HermesReadiness['reason']>, message: string, version?: string): HermesReadiness {
  return { ready: false, reason, message, ...(version ? { version } : {}) };
}

/** Whether a Hermes bot can run in R, once hermesGate passed. Never throws.
 *  Writes R's settings when they are wrong. */
export async function hermesReadiness(deps: HermesReadinessDeps): Promise<HermesReadiness> {
  try {
    const { exe, env, version } = deps;
    const wrong = await applyHermesSettings(deps.run, exe, env);
    if (wrong.length > 0) return notReady('config-mismatch', `wmux could not apply these Hermes settings: ${wrong.join(', ')}.`, version);
    if (!hermesHasModel(await hermesConfigGet(deps.run, exe, env, 'model'))) {
      return notReady('not-set-up', 'wmux\'s Hermes has no model yet.', version);
    }
    const key = `${exe}\0${deps.stamp?.(exe) ?? ''}\0${version}`;
    let probe = probeCache.get(key);
    if (!probe) {
      probe = await deps.probe(exe, env);
      // Only a pass is remembered: the missing extra is added in a terminal
      // (HERMES_MCP_FIX_COMMAND) without touching the executable.
      if (probe.ok) probeCache.set(key, probe);
    }
    if (!probe.ok) {
      if (probe.reason !== 'mcp-missing') return notReady('unknown', probe.detail, version);
      const command = hermesHomeLine(deps.platform ?? process.platform, env, HERMES_MCP_FIX_COMMAND);
      return { ...notReady('mcp-missing', probe.detail, version), ...(command ? { command } : {}) };
    }
    return { ready: true, version };
  } catch (err) {
    return notReady('unknown', `Hermes could not be checked (${err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200)}).`);
  }
}

/** The turn error for a not-ready engine: classified `hermes_not_ready`, or
 *  one worth trying again when Hermes will be ready by itself. Pure. */
export function hermesNotReadyMessage(r: HermesReadiness): string {
  const lead = r.reason === 'preparing' || r.reason === 'prepare-failed' || r.reason === 'updating' ? HERMES_NOT_YET_LEAD : HERMES_NOT_READY_LEAD;
  return `${lead} ${r.message ?? r.reason ?? 'unknown reason'}`;
}

// ── the setup tab ───────────────────────────────────────────────────────────

const pwshQuote = (s: string): string => `'${s.replace(/['‘’‚‛]/g, (c) => c + c)}'`;
const shQuote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/** `command` (a `hermes …` line) for the owner's shell, with R named: as
 *  written it would change the owner's own Hermes home. Null when R cannot be
 *  typed. Pure. */
export function hermesHomeLine(platform: NodeJS.Platform, env: Record<string, string>, command: string): string | null {
  const root = env.HERMES_HOME;
  if (!root || /[\r\n\0]/.test(root)) return null;
  return platform === 'win32' ? `$env:HERMES_HOME=${pwshQuote(root)}; ${command}` : `HERMES_HOME=${shQuote(root)} ${command}`;
}

/** The line a terminal tab runs for the one-time setup: Hermes's own `hermes
 *  model` against R, with the allowlisted environment on POSIX (`env -i`).
 *  Windows shells cannot clear the environment here; the gateway check before
 *  a bot attaches restarts any gateway this tab started. Null when a path
 *  cannot be typed safely in that shell. Pure. */
export function hermesSetupLine(platform: NodeJS.Platform, shell: string | undefined, exe: string, env: Record<string, string>): string | null {
  const root = env.HERMES_HOME;
  if (/[\r\n\0]/.test(exe + root)) return null;
  if (platform === 'win32') {
    const base = (shell ?? '').split(/[\\/]/).pop()?.toLowerCase() ?? '';
    if (base.startsWith('cmd')) {
      if (/["%]/.test(exe + root)) return null;
      const locks = env.HERMES_GATEWAY_LOCK_DIR;
      return `set "HERMES_HOME=${root}" & ${locks ? `set "HERMES_GATEWAY_LOCK_DIR=${locks}" & ` : ''}"${exe}" model`;
    }
    const locks = env.HERMES_GATEWAY_LOCK_DIR;
    return `$env:HERMES_HOME=${pwshQuote(root)}; ${locks ? `$env:HERMES_GATEWAY_LOCK_DIR=${pwshQuote(locks)}; ` : ''}& ${pwshQuote(exe)} model`;
  }
  const vars = Object.entries(env).filter(([k]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k)).map(([k, v]) => `${k}=${shQuote(v)}`).join(' ');
  return `env -i ${vars} ${shQuote(exe)} model`;
}
