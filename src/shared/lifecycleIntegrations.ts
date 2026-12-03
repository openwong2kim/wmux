import * as fs from 'fs';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { createHash, randomBytes } from 'crypto';
import { NATIVE_HOOKS_MARKER } from './hooks/hookFlavours';
import { findNativeHooksSource } from './hooks/compatHookInstall';
import { CODEX_NOTIFY_BASENAME, CODEX_HOOKS_BRIDGE_BASENAME } from './configIO';
import {
  readCodexNotifyStatus,
  registerCodexNotify,
  type CodexNotifyStatus,
  type RegisterNotifyResult,
  readCodexHooksStatus,
  registerCodexHooks,
  type CodexHooksStatus,
  type CodexHooksRegisterResult,
} from './mcpRegistration';

/** Stable bundle/install names for first-party lifecycle integrations. */
export const OPENCODE_PLUGIN_BUNDLE_BASENAME = 'wmux-opencode-plugin.js';
export const OPENCODE_PLUGIN_INSTALL_BASENAME = 'wmux.js';
export const CODEX_NOTIFY_MANAGED_MARKER = 'wmux ↔ Codex CLI notify bridge';
export const OPENCODE_PLUGIN_MANAGED_MARKER = 'wmux-managed: opencode-lifecycle-bridge';
/** First line of the hooks bridge — same string as the bridge source carries. */
export const CODEX_HOOKS_MANAGED_MARKER = 'wmux-managed: codex-hooks-bridge';

export type LifecycleAssetState =
  | 'current'
  | 'missing'
  | 'stale'
  | 'foreign'
  | 'source-missing'
  | 'error';

export interface LifecycleAssetSpec {
  sourcePath: string | null;
  destinationPath: string;
  /** Any one marker identifies an older or current wmux-owned destination. */
  ownershipMarkers: readonly string[];
  /** Runtime modules installed beside this entry point before it is registered. */
  dependencies?: readonly LifecycleAssetSpec[];
  /** File mode of the installed copy, from the moment it appears. Default 0o600. */
  mode?: number;
}

export interface LifecycleAssetStatus {
  sourcePath: string | null;
  destinationPath: string;
  state: LifecycleAssetState;
  error: string | null;
}

export interface LifecycleAssetInstallOutcome extends LifecycleAssetStatus {
  action: 'none' | 'installed' | 'refreshed';
}

/** Remove the files an earlier run left beside `destinationPath` whose names
 *  start with `prefix` (by default its asides, still running then); best effort. */
export function sweepAsides(destinationPath: string, prefix = `${path.basename(destinationPath)}.previous`): void {
  const dir = path.dirname(destinationPath);
  let names: string[];
  try { names = fs.readdirSync(dir); } catch { return; }
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    try { fs.unlinkSync(path.join(dir, name)); } catch { /* still running: next time */ }
  }
}

function isMissingError(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}

/** Read-only freshness/ownership check. Never creates a directory or throws. */
export function inspectLifecycleAsset(spec: LifecycleAssetSpec): LifecycleAssetStatus {
  return inspectAsset(spec).status;
}

/** The check, plus the source bytes it read, so an install reads them once. */
function inspectAsset(spec: LifecycleAssetSpec): { status: LifecycleAssetStatus; source?: Buffer } {
  const base = {
    sourcePath: spec.sourcePath,
    destinationPath: spec.destinationPath,
    error: null,
  };
  if (!spec.sourcePath || !fs.existsSync(spec.sourcePath)) {
    return { status: { ...base, state: 'source-missing' } };
  }

  let source: Buffer;
  try {
    source = fs.readFileSync(spec.sourcePath);
  } catch (error) {
    return { status: { ...base, state: 'error', error: String(error) } };
  }

  let destination: Buffer;
  try {
    destination = fs.readFileSync(spec.destinationPath);
  } catch (error) {
    if (isMissingError(error)) return { status: { ...base, state: 'missing' }, source };
    return { status: { ...base, state: 'error', error: String(error) } };
  }

  for (const dependency of spec.dependencies ?? []) {
    const status = inspectLifecycleAsset(dependency);
    if (status.state !== 'current') {
      return { status: { ...base, state: status.state === 'missing' ? 'stale' : status.state, error: status.error }, source };
    }
  }
  if (source.equals(destination)) return { status: { ...base, state: 'current' } };
  const destinationText = destination.toString('utf8');
  const owned = spec.ownershipMarkers.some((marker) => destinationText.includes(marker));
  return { status: { ...base, state: owned ? 'stale' : 'foreign' }, source };
}

/**
 * Install or refresh one wmux-owned lifecycle asset atomically. A destination
 * without a wmux marker is reported as foreign and is never overwritten.
 */
export function installLifecycleAsset(spec: LifecycleAssetSpec): LifecycleAssetInstallOutcome {
  for (const dependency of spec.dependencies ?? []) {
    const outcome = installLifecycleAsset(dependency);
    if (outcome.state !== 'current') return {
      sourcePath: spec.sourcePath, destinationPath: spec.destinationPath,
      state: outcome.state, error: outcome.error, action: 'none',
    };
  }
  const { status: before, source } = inspectAsset(spec);
  if ((before.state !== 'missing' && before.state !== 'stale') || !source) {
    return { ...before, action: 'none' };
  }

  try {
    const destinationDir = path.dirname(spec.destinationPath);
    if (!fs.existsSync(destinationDir)) {
      fs.mkdirSync(destinationDir, { recursive: true, mode: 0o700 });
    }
    const tempPath = `${spec.destinationPath}.${process.pid}-${randomBytes(6).toString('hex')}.tmp`;
    fs.writeFileSync(tempPath, source, { mode: spec.mode ?? 0o600 });
    try {
      fs.renameSync(tempPath, spec.destinationPath);
    } catch (error) {
      try { fs.unlinkSync(tempPath); } catch { /* best-effort cleanup */ }
      throw error;
    }
    return {
      sourcePath: spec.sourcePath,
      destinationPath: spec.destinationPath,
      state: 'current',
      error: null,
      action: before.state === 'missing' ? 'installed' : 'refreshed',
    };
  } catch (error) {
    return {
      sourcePath: spec.sourcePath,
      destinationPath: spec.destinationPath,
      state: 'error',
      error: String(error),
      action: 'none',
    };
  }
}

/** Locate one bundled lifecycle asset from CLI, packaged, or repo layouts. */
export function findLifecycleAssetSourceFrom(
  startDir: string,
  bundleBasename: string,
  devRelativePath: readonly string[],
): string | null {
  const candidates = [
    bundleBasename,
    path.join('cli-bundle', bundleBasename),
    // A source checkout is authoritative in development. Checking it before
    // dist prevents an old build from downgrading an installed integration.
    path.join(...devRelativePath),
    path.join('dist', 'cli-bundle', bundleBasename),
  ];
  let current = startDir;
  for (let i = 0; i < 6; i++) {
    for (const relative of candidates) {
      const candidate = path.join(current, relative);
      if (fs.existsSync(candidate)) return candidate;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

export interface LifecycleIntegrationPaths {
  home: string;
  codex: LifecycleAssetSpec;
  opencode: LifecycleAssetSpec;
  codexHooksBridge: LifecycleAssetSpec;
  /** The native bridge's copy for the Codex entries (core/wmux-native), or
   *  null when this build ships none. */
  codexNative: LifecycleAssetSpec | null;
}

/** The Codex entries' own copy of wmux-native. Not ~/.wmux/hooks/wmux-native,
 *  which older wmux builds refresh with a binary that has no Codex bridge: a
 *  Codex entry naming it would then lose every event. No older build writes
 *  this name. */
export function codexNativeBasename(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? 'wmux-codex-native.exe' : 'wmux-codex-native';
}

/** What `wmux-native codex --self-test` prints: the SHA-256 (CRLF read as LF)
 *  of each bridge the binary was ported from. */
const CODEX_SELF_TEST = /^wmux-codex protocol 1 hooks ([0-9a-f]{64}) notify ([0-9a-f]{64}) thread ([0-9a-f]{64})$/;
const CODEX_SELF_TEST_TIMEOUT_MS = 5000;

function lfSha256(file: string): string | null {
  try {
    const text = fs.readFileSync(file).toString('latin1').replace(/\r\n/g, '\n');
    return createHash('sha256').update(Buffer.from(text, 'latin1')).digest('hex');
  } catch {
    return null;
  }
}

/** Which Codex entries may run `binary`: each one whose bridge, and the
 *  thread module beside it, are the files the binary was ported from. Runs
 *  the binary's self-test once; anything else (it does not start, times out,
 *  prints something else) passes nothing. */
export function checkCodexNativePins(
  binary: string,
  bridges: { hooks: string; notify: string; thread: string },
): { hooks: boolean; notify: boolean; reason: string | null } {
  const none = (reason: string) => ({ hooks: false, notify: false, reason });
  if (!fs.existsSync(binary)) return none('not installed');
  const run = spawnSync(binary, ['codex', '--self-test'], {
    encoding: 'utf8', timeout: CODEX_SELF_TEST_TIMEOUT_MS, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (run.error || run.status !== 0) return none(`self-test did not run (${run.error?.message ?? `exit ${run.status}`})`);
  const pins = CODEX_SELF_TEST.exec(run.stdout.trim());
  if (!pins) return none('self-test answered something else');
  const thread = lfSha256(bridges.thread) === pins[3];
  const hooks = thread && lfSha256(bridges.hooks) === pins[1];
  const notify = thread && lfSha256(bridges.notify) === pins[2];
  return { hooks, notify, reason: hooks && notify ? null : 'ported from other bridges than the ones installed' };
}

function resolveOpenCodeConfigHome(home: string): string {
  const xdgConfigHome = process.env.XDG_CONFIG_HOME;
  return xdgConfigHome && path.isAbsolute(xdgConfigHome)
    ? xdgConfigHome
    : path.join(home, '.config');
}

export function resolveLifecycleIntegrationPaths(home: string, startDir: string): LifecycleIntegrationPaths {
  const basename = 'wmux-codex-thread.mjs';
  const codexThread: LifecycleAssetSpec = {
    sourcePath: findLifecycleAssetSourceFrom(startDir, basename, ['integrations', 'codex', 'bin', basename]),
    destinationPath: path.join(home, '.wmux', 'hooks', basename),
    ownershipMarkers: ['wmux-managed: codex-thread-attribution'],
  };
  return {
    home,
    codex: {
      sourcePath: findLifecycleAssetSourceFrom(
        startDir,
        CODEX_NOTIFY_BASENAME,
        ['integrations', 'codex', 'bin', CODEX_NOTIFY_BASENAME],
      ),
      destinationPath: path.join(home, '.wmux', 'hooks', CODEX_NOTIFY_BASENAME),
      ownershipMarkers: [CODEX_NOTIFY_MANAGED_MARKER],
      dependencies: [codexThread],
    },
    codexHooksBridge: {
      sourcePath: findLifecycleAssetSourceFrom(
        startDir,
        CODEX_HOOKS_BRIDGE_BASENAME,
        ['integrations', 'codex', 'bin', CODEX_HOOKS_BRIDGE_BASENAME],
      ),
      destinationPath: path.join(home, '.wmux', 'hooks', CODEX_HOOKS_BRIDGE_BASENAME),
      ownershipMarkers: [CODEX_HOOKS_MANAGED_MARKER],
      dependencies: [codexThread],
    },
    codexNative: {
      sourcePath: findNativeHooksSource(startDir),
      destinationPath: path.join(home, '.wmux', 'hooks', codexNativeBasename()),
      ownershipMarkers: [NATIVE_HOOKS_MARKER],
      mode: 0o755,
    },
    opencode: {
      sourcePath: findLifecycleAssetSourceFrom(
        startDir,
        OPENCODE_PLUGIN_BUNDLE_BASENAME,
        ['integrations', 'opencode', 'plugins', OPENCODE_PLUGIN_INSTALL_BASENAME],
      ),
      destinationPath: path.join(
        resolveOpenCodeConfigHome(home),
        'opencode',
        'plugins',
        OPENCODE_PLUGIN_INSTALL_BASENAME,
      ),
      ownershipMarkers: [OPENCODE_PLUGIN_MANAGED_MARKER, 'wmux ↔ OpenCode plugin bridge'],
    },
  };
}

export interface LifecycleCodexNotifyStatus extends Omit<CodexNotifyStatus, 'state'> {
  /** stale = wmux-shaped config points somewhere other than the managed current file. */
  state: CodexNotifyStatus['state'] | 'stale';
}

export interface LifecycleIntegrationsStatus {
  codexBridge: LifecycleAssetStatus;
  codexNotify: LifecycleCodexNotifyStatus;
  opencodePlugin: LifecycleAssetStatus;
  /**
   * The hooks bridge lane (#1107). `codexHooksBridge` is the script file;
   * `codexHooks` is the config.toml block + the honesty verdict: 'written'
   * means the block is in place but Codex will not run it until the operator
   * approves it (silently), 'active' means it has actually fired since.
   */
  codexHooksBridge: LifecycleAssetStatus;
  codexHooks: CodexHooksStatus;
}

const normalizePath = (value: string): string => value.replace(/\\/g, '/');

export function statusLifecycleIntegrations(paths: LifecycleIntegrationPaths): LifecycleIntegrationsStatus {
  const rawNotify = readCodexNotifyStatus(paths.home);
  let codexNotify: LifecycleCodexNotifyStatus = rawNotify;
  if (rawNotify.state === 'wmux') {
    const configuredPath = rawNotify.path;
    const pathMatches = !!configuredPath
      && normalizePath(configuredPath) === normalizePath(paths.codex.destinationPath);
    const scriptExists = !!configuredPath && fs.existsSync(configuredPath);
    // A native bridge that is gone fails every notification.
    const nativeExists = !rawNotify.native || fs.existsSync(rawNotify.native);
    if (!pathMatches || !scriptExists || !nativeExists) codexNotify = { ...rawNotify, state: 'stale' };
  }
  return {
    codexBridge: inspectLifecycleAsset(paths.codex),
    codexNotify,
    opencodePlugin: inspectLifecycleAsset(paths.opencode),
    codexHooksBridge: inspectLifecycleAsset(paths.codexHooksBridge),
    codexHooks: readCodexHooksStatus(paths.home, paths.codexHooksBridge.destinationPath),
  };
}

export interface LifecycleIntegrationsInstallOutcome {
  ok: boolean;
  /** The Codex entries' native bridge: its copy, and the binary the entries
   *  were given (null: node), with why not when they run node. */
  codexNative: { copy: LifecycleAssetInstallOutcome | null; hooks: string | null; notify: string | null; reason: string | null };
  codexBridge: LifecycleAssetInstallOutcome;
  codexNotify: RegisterNotifyResult | null;
  opencodePlugin: LifecycleAssetInstallOutcome;
  codexHooksBridge: LifecycleAssetInstallOutcome;
  codexHooks: CodexHooksRegisterResult | null;
}

export interface InstallLifecycleIntegrationsOptions {
  /**
   * Output of `codex --version`, probed by the caller (the CLI). null = the
   * probe could not run. The hooks block is only written when this proves the
   * codex-cli is at/above the bisected 0.141.0 floor — fail closed, because
   * 0.140.0 parses the block, advertises the feature, and silently fires
   * nothing. Omitted (undefined) skips registration entirely, for callers
   * that have not probed and must not guess.
   */
  codexVersionOutput?: string | null;
}

/**
 * Install/refresh runtime assets and register Codex notify without clobbering
 * conflicts.
 *
 * The hooks bridge (#1107) follows approve-then-verify: the script is
 * installed and the `[[hooks.*]]` block written, but the result is never
 * "installed and working" — Codex requires the operator to trust the hook and
 * says nothing when they haven't. `statusLifecycleIntegrations().codexHooks`
 * is the verdict: 'written' until the bridge actually fires post-approval.
 */
export function installLifecycleIntegrations(
  paths: LifecycleIntegrationPaths,
  options: InstallLifecycleIntegrationsOptions = {},
): LifecycleIntegrationsInstallOutcome {
  const codexBridge = installLifecycleAsset(paths.codex);
  const opencodePlugin = installLifecycleAsset(paths.opencode);
  const codexHooksBridge = installLifecycleAsset(paths.codexHooksBridge);
  const codexNative = prepareCodexNative(paths);
  const codexNotify = codexBridge.state === 'current'
    ? registerCodexNotify(paths.home, paths.codex.destinationPath, codexNative.notify)
    : null;
  const codexHooks = codexHooksBridge.state === 'current'
    && options.codexVersionOutput !== undefined
    ? registerCodexHooks(paths.home, paths.codexHooksBridge.destinationPath, options.codexVersionOutput, codexNative.hooks)
    : null;
  const fatalStates = new Set<LifecycleAssetState>(['source-missing', 'error']);
  // `ok` deliberately tolerates source-missing for codexHooksBridge: the hooks
  // bridge is the newest asset, so installs built before it existed report
  // source-missing for it and that must not fail an otherwise-good setup run.
  // A real write error is still fatal. Its own outcome field carries the detail.
  return {
    ok: !fatalStates.has(codexBridge.state) && !fatalStates.has(opencodePlugin.state)
      && codexHooksBridge.state !== 'error',
    codexNative,
    codexBridge,
    codexNotify,
    opencodePlugin,
    codexHooksBridge,
    codexHooks,
  };
}

/**
 * Install or refresh the Codex entries' copy of wmux-native, then decide, per
 * entry, whether it runs that copy: only when the copy is in place and its
 * self-test names the bridges just installed. Otherwise the entry runs node,
 * in the form it always had. A copy that could not be refreshed (a running
 * exe on Windows) is still used when the copy in place passes.
 */
function prepareCodexNative(paths: LifecycleIntegrationPaths): LifecycleIntegrationsInstallOutcome['codexNative'] {
  const spec = paths.codexNative;
  if (!spec) return { copy: null, hooks: null, notify: null, reason: 'not shipped with this build' };
  const copy = installLifecycleAsset(spec);
  const thread = path.join(path.dirname(paths.codex.destinationPath), 'wmux-codex-thread.mjs');
  const pins = checkCodexNativePins(spec.destinationPath, {
    hooks: paths.codexHooksBridge.destinationPath,
    notify: paths.codex.destinationPath,
    thread,
  });
  return {
    copy,
    hooks: pins.hooks ? spec.destinationPath : null,
    notify: pins.notify ? spec.destinationPath : null,
    reason: copy.state === 'source-missing' && pins.reason === 'not installed' ? 'not shipped with this build' : pins.reason,
  };
}
