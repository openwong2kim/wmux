import * as fs from 'fs';
import * as path from 'path';
import { execFile } from 'child_process';
import { randomBytes } from 'crypto';
import { NATIVE_HOOKS_MARKER } from './hooks/hookFlavours';
import { findNativeHooksSource } from './hooks/compatHookInstall';
import { readClaudeRuntime } from './hooks/claudeNativeHook';
import { CODEX_NOTIFY_BASENAME, CODEX_HOOKS_BRIDGE_BASENAME, findCodexHooksBlock } from './configIO';
import { dataSuffix } from './constants';
import { getMcpTarget } from './mcpTargets';
import {
  CODEX_SELF_TEST_TIMEOUT_MS,
  cacheCodexSelfTest,
  cachedCodexSelfTest,
  checkCodexNativePins,
  codexPinsFromSelfTest,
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

/**
 * Move a staged copy that passed into place.
 *   unix: one rename, which replaces atomically; a running copy keeps its
 *         inode.
 *   Windows: a running exe cannot be replaced, only renamed: it goes aside,
 *         the staged copy takes its name, and only if that second rename
 *         fails is the aside renamed back (a filesystem undo; nothing failed
 *         a probe). An aside still running is swept on a later run (sweepAsides).
 */
export function swapIn(staged: string, dest: string, hasCurrent: boolean, platform: NodeJS.Platform): void {
  if (platform !== 'win32' || !hasCurrent) {
    fs.renameSync(staged, dest);
    return;
  }
  const aside = `${dest}.previous-${process.pid}-${randomBytes(4).toString('hex')}`;
  fs.renameSync(dest, aside);
  try {
    fs.renameSync(staged, dest);
  } catch (error) {
    // Undo; if that fails too the name stays empty and the aside is kept
    // (see sweep). Either way the first failure is the one reported.
    try { fs.renameSync(aside, dest); } catch { /* the aside is kept */ }
    throw error;
  }
  try { fs.unlinkSync(aside); } catch { /* still running: swept next time */ }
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
      try {
        fs.renameSync(tempPath, spec.destinationPath);
      } catch (error) {
        // Windows refuses to replace a running exe, but lets it be renamed.
        if (process.platform !== 'win32' || before.state !== 'stale') throw error;
        swapIn(tempPath, spec.destinationPath, true, 'win32');
      }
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

export { checkCodexNativePins };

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
   *  were given (null: node; undefined: not checked, the form in place
   *  stays), with why not when they run node. `selfTestTimedOut`: the copy
   *  could not be checked, so an entry already on it stays there, and
   *  `reason` says what follows. `runtimeNode`: the operator chose node
   *  (`wmux setup-hooks --runtime node`). */
  codexNative: {
    copy: LifecycleAssetInstallOutcome | null;
    hooks: string | null | undefined;
    notify: string | null | undefined;
    reason: string | null;
    selfTestTimedOut?: true;
    runtimeNode?: true;
  };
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
  /** How long the Codex copy's self-test may take. */
  selfTestTimeoutMs?: number;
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
  const codexNative = prepareCodexNative(paths, options.selfTestTimeoutMs);
  const codexNotify = codexBridge.state === 'current'
    ? registerCodexNotify(paths.home, paths.codex.destinationPath, codexNative.notify)
    : null;
  const codexHooks = codexHooksBridge.state === 'current'
    && options.codexVersionOutput !== undefined
    ? registerCodexHooks(paths.home, paths.codexHooksBridge.destinationPath, options.codexVersionOutput, codexNative.hooks)
    : null;
  // Report the runtime each entry in config.toml now runs, which can differ
  // from what was offered: Codex on Windows runs a spaced binary path through
  // node, a hooks block Codex already runs keeps its runtime, and a skipped
  // registration leaves the entry in place as it was.
  const timedOut = codexNative.selfTestTimedOut === true;
  if (codexNative.hooks !== undefined || timedOut) {
    const configPath = getMcpTarget('codex')?.configPath(paths.home);
    codexNative.hooks = configPath ? writtenHooksNative(configPath) : null;
  }
  if (codexNative.notify !== undefined || timedOut) {
    codexNative.notify = readCodexNotifyStatus(paths.home).native ?? null;
  }
  if (codexNative.runtimeNode && codexNative.hooks) {
    codexNative.reason += `; the Codex hooks stay on ${codexNative.hooks}: they work, and Codex would run changed ones only after you approve them again. `
      + `To move them too, delete the block between the two "${CODEX_HOOKS_MANAGED_MARKER}" lines in ${getMcpTarget('codex')?.configPath(paths.home)}, `
      + 'run `wmux setup-hooks --runtime node` again, then start Codex and approve the wmux hooks';
  }
  if (timedOut && paths.codexNative) {
    if (codexNative.notify && normalizePath(codexNative.notify) === normalizePath(paths.codexNative.destinationPath)) {
      codexNative.reason += '; notify stays on the native copy, and the next wmux start tests it again';
    } else if (codexNative.notify) {
      // The shared wmux-native an older wmux registered: unchecked, so it stays.
      codexNative.reason += `; notify stays on ${codexNative.notify}`;
    } else if (codexNotify && !codexNotify.skipped) {
      codexNative.reason += '; notify runs on node until `wmux setup-hooks` runs again';
    }
  }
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

/** The native binary the hooks block in `configPath` runs on this platform, or null for node. */
function writtenHooksNative(configPath: string): string | null {
  try {
    const block = findCodexHooksBlock(fs.readFileSync(configPath, 'utf8'));
    return block && !('unterminated' in block) ? block.commandNative : null;
  } catch {
    return null;
  }
}

/**
 * Install or refresh the Codex entries' copy of wmux-native, then decide, per
 * entry, whether it runs that copy: only when the copy is in place and its
 * self-test names the bridges just installed. Otherwise the entry runs node,
 * in the form it always had. A copy that could not be refreshed (a running
 * exe on Windows) is still used when the copy in place passes. A self-test
 * that timed out proves nothing: an entry already on the copy stays (undefined),
 * and a first install writes node.
 */
function prepareCodexNative(paths: LifecycleIntegrationPaths, selfTestTimeoutMs?: number): LifecycleIntegrationsInstallOutcome['codexNative'] {
  // An isolated instance shares ~/.codex and ~/.wmux/hooks with the installed
  // wmux, so it must not point the real entries at its own build (Claude's
  // entries follow the same rule). The form in place stays, checked as the
  // app's boot registration checks it.
  if (dataSuffix() !== '') return { copy: null, hooks: undefined, notify: undefined, reason: 'an isolated instance leaves the runtime as it is' };
  const spec = paths.codexNative;
  if (!spec) return { copy: null, hooks: null, notify: null, reason: 'not shipped with this build' };
  const codexConfig = getMcpTarget('codex')?.configPath(paths.home);
  if (!codexConfig || !fs.existsSync(codexConfig)) return { copy: null, hooks: null, notify: null, reason: 'Codex is not set up' };
  // One choice for every agent's entries (`wmux setup-hooks --runtime node`).
  if (readClaudeRuntime(path.dirname(spec.destinationPath)) === 'node') {
    // Hooks that stay on the copy (see registerCodexHooks) still get its newer builds.
    const hooks = writtenHooksNative(codexConfig);
    const copy = hooks && normalizePath(hooks) === normalizePath(spec.destinationPath) ? installLifecycleAsset(spec) : null;
    return { copy, hooks: null, notify: null, reason: 'node was chosen with `wmux setup-hooks --runtime node`', runtimeNode: true };
  }
  const copy = installLifecycleAsset(spec);
  // Never run a file wmux does not own (no marker): it is not wmux's copy.
  // Checked on the file itself, since an install that had no source to
  // compare (none shipped) never looked at it.
  if (copy.state === 'foreign' || (fs.existsSync(spec.destinationPath) && !ownedByWmux(spec))) return { copy, hooks: null, notify: null, reason: `${spec.destinationPath} is not wmux's` };
  const thread = path.join(path.dirname(paths.codex.destinationPath), 'wmux-codex-thread.mjs');
  const pins = checkCodexNativePins(spec.destinationPath, {
    hooks: paths.codexHooksBridge.destinationPath,
    notify: paths.codex.destinationPath,
    thread,
  }, selfTestTimeoutMs);
  if (pins.timedOut) return { copy, hooks: undefined, notify: undefined, reason: pins.reason, selfTestTimedOut: true };
  return {
    copy,
    hooks: pins.hooks ? spec.destinationPath : null,
    notify: pins.notify ? spec.destinationPath : null,
    reason: pins.reason === null ? null
      // The copy could not be refreshed (a running exe on Windows): that is
      // the cause, not the older copy's pins.
      : copy.state === 'error' ? `could not refresh the copy: ${copy.error}`
        : copy.state === 'source-missing' && pins.reason === 'not installed' ? 'not shipped with this build' : pins.reason,
  };
}

/** True when the file at the spec's destination exists and carries one of its
 *  ownership markers: only then is it wmux's to run. */
function ownedByWmux(spec: LifecycleAssetSpec): boolean {
  try {
    const text = fs.readFileSync(spec.destinationPath).toString('latin1');
    return spec.ownershipMarkers.some((marker) => text.includes(marker));
  } catch {
    return false;
  }
}

/** What a boot-time refresh of the Codex entries' native copy did. */
export type CodexNativeBootOutcome =
  | { state: 'isolated' | 'no-source' | 'not-in-use'; notify: RegisterNotifyResult }
  /** `native`: notify was given the copy, not node. `reason`: why it was given
   *  node, or why the copy could not be refreshed or checked. */
  | { state: 'checked'; copy: LifecycleAssetInstallOutcome; notify: RegisterNotifyResult; native: boolean; reason: string | null };

/** The copy's Codex self-test answer; null when it did not run or failed, and
 *  'timeout' when it gave none in time, which proves nothing about the copy. */
const runCodexSelfTest = (binary: string, timeout: number): Promise<{ line: string } | 'timeout' | null> =>
  new Promise((resolve) => {
    try {
      execFile(binary, ['codex', '--self-test'], { encoding: 'utf8', timeout, windowsHide: true }, (error, stdout) => {
        if (!error) resolve({ line: String(stdout).trim() });
        else resolve(error.killed ? 'timeout' : null);
      });
    } catch {
      // Thrown, not passed to the callback, for a file that is no program (ENOEXEC).
      resolve(null);
    }
  });

/** True when the Codex notify entry runs `copy` (and this is not an isolated
 *  instance): a boot refresh touches only a copy an install put in use, and
 *  never installs one. */
export function codexNativeCopyInUse(home: string, copy: string): boolean {
  if (dataSuffix() !== '') return false;
  const notify = readCodexNotifyStatus(home);
  return notify.state === 'wmux' && !!notify.native && normalizePath(notify.native) === normalizePath(copy);
}

/**
 * Bring the Codex entries' native copy up to the shipped build at boot, after
 * the bridges beside it were refreshed, then re-register notify against it.
 * Without this an upgrade that changes a bridge would leave the older copy
 * failing its pins, and the entry would go back to node for good. Only a copy
 * the notify entry names is refreshed (an install chose native); an isolated
 * instance leaves it to the installed wmux. The self-test runs off the
 * caller's thread, and its answer is cached by size and mtime.
 *
 * When the refresh fails, the entry stays on the copy in place, so the next
 * start tries again: on node, no later start would. The copy hands a run to
 * node itself when it was ported from another bridge than the one beside it.
 * It stays after a self-test that timed out too: the first run of a new file is
 * when an antivirus scan is slowest. Nothing is recorded then.
 */
export async function refreshCodexNativeAtBoot(paths: LifecycleIntegrationPaths, selfTestTimeoutMs = CODEX_SELF_TEST_TIMEOUT_MS): Promise<CodexNativeBootOutcome> {
  // Anything else registers as a caller that does not check.
  const plain = (state: 'isolated' | 'no-source' | 'not-in-use') =>
    ({ state, notify: registerCodexNotify(paths.home, paths.codex.destinationPath) });
  if (dataSuffix() !== '') return plain('isolated');
  const spec = paths.codexNative;
  if (!spec?.sourcePath || !fs.existsSync(spec.sourcePath)) return plain('no-source');
  if (!codexNativeCopyInUse(paths.home, spec.destinationPath)) return plain('not-in-use');
  // Asides an earlier refresh left while they ran. With the name empty (a swap
  // whose undo failed) an aside is the only copy left, so it stays.
  if (fs.existsSync(spec.destinationPath)) sweepAsides(spec.destinationPath);
  const copy = installLifecycleAsset(spec);
  const binary = spec.destinationPath;
  const owned = copy.state !== 'foreign' && ownedByWmux(spec);
  const keepNative = (reason: string): CodexNativeBootOutcome =>
    ({ state: 'checked', copy, notify: registerCodexNotify(paths.home, paths.codex.destinationPath, binary), native: true, reason });
  if (copy.state === 'error' && owned) return keepNative(`could not refresh the copy: ${copy.error}`);
  let line = owned ? cachedCodexSelfTest(binary) : null;
  if (line === null && owned) {
    const answer = await runCodexSelfTest(binary, selfTestTimeoutMs);
    if (answer === 'timeout') return keepNative(`self-test gave no answer in ${selfTestTimeoutMs} ms; the next start tests the copy again`);
    line = answer?.line ?? null;
    if (line !== null) cacheCodexSelfTest(binary, line);
  }
  const pins = line === null
    ? { notify: false, reason: owned ? 'self-test did not run' : `${binary} is not wmux's` }
    : codexPinsFromSelfTest(line, {
      notify: paths.codex.destinationPath,
      thread: path.join(path.dirname(paths.codex.destinationPath), 'wmux-codex-thread.mjs'),
    });
  const notify = registerCodexNotify(paths.home, paths.codex.destinationPath, pins.notify ? binary : null);
  return { state: 'checked', copy, notify, native: pins.notify, reason: pins.notify ? null : pins.reason };
}
