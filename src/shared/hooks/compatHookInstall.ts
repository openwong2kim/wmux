// Opt-in installer for the shared Claude-compatible hook bridge.
//
// Driven entirely by COMPAT_HOOK_FLAVOURS: the flavour row says where the CLI
// loads hooks from, which events to register and in which command form. Only
// the `owned-file` strategy is wired (GitHub Copilot CLI): wmux writes a file of
// its own into a directory the CLI scans, so no user settings file is ever
// parsed or rewritten, and uninstall is deleting that file. The `owned-module`
// strategy (Oh My Pi) is the same, with a shipped extension module as the file.
// The `owned-groups-file` strategy (Grok) is the same, in Claude Code's group
// shape with a shell command line.
// Two strategies are the exception: they edit a file of the user's, because the
// CLI reads user hooks from nowhere else, and only when the user runs
// `wmux setup-hooks --agent <flavour>`:
// - `toml-hooks`: jcode's ~/.jcode/config.toml;
// - `settings-hooks-key`: the `hooks` key of Qwen Code's ~/.qwen/settings.json
//   and Gemini CLI's ~/.gemini/settings.json (rows with `wired: true`).
// Both add and remove only the entries wmux wrote (command hooks named `wmux`
// running the shared bridge for that flavour), keep everything else, and leave
// a file they cannot edit safely (comments, unparsable) alone, printing the
// lines to add instead.
//
// Idempotent by construction: install refreshes only a file whose every entry
// runs the shared bridge for this flavour (the ownership proof), reports
// anything else as foreign and leaves it alone, and writes nothing when the
// file is already current.
//
// Command form: when the native bridge (core/wmux-native) ships beside this
// code, its copy under ~/.wmux/hooks/ is what the entries run, once it has
// shown it runs here; otherwise they run `node` on the shared bridge script.
// Both are owned forms, so moving between them is a refresh.
//
// Honesty: "written" is all this module can say. Whether the CLI loads the file
// is the CLI's business; the bridge's per-flavour log under ~/.wmux/ is where
// the first real signal shows up.

import * as fs from 'fs';
import * as path from 'path';
import { writeJsonAtomic, writeTextAtomic } from '../settingsFile';
import { inspectTomlHooks, planTomlHooksInstall, planTomlHooksRemove, type TomlHookPlan } from './tomlHookEntries';
import { inspectJsonHooks, jsonHookLeaf, planJsonHooksInstall, planJsonHooksRemove, type JsonHookPlan } from './jsonHookEntries';
import {
  expectationKey,
  prepareProbedNative,
  recordedVerdictOf,
  runProbe,
  type ProbeExpectation,
  type ProbeVerdict,
} from '../probedNative';
import {
  findLifecycleAssetSourceFrom,
  installLifecycleAsset,
  inspectLifecycleAsset,
  type LifecycleAssetInstallOutcome,
  type LifecycleAssetSpec,
  type LifecycleAssetStatus,
} from '../lifecycleIntegrations';
import {
  COMPAT_HOOK_FLAVOURS,
  COMPAT_HOOK_FLAVOUR_IDS,
  NATIVE_HOOKS_MARKER,
  SHARED_HOOKS_BRIDGE_BASENAME,
  SHARED_HOOKS_BRIDGE_MARKER,
  compatHookExecArgs,
  compatHookShellCommand,
  nativeHooksBasename,
  type CompatHookFlavourId,
} from './hookFlavours';

/** State of wmux's entry in the CLI's hook config. */
export type CompatHookConfigState =
  /** No wmux file (and nothing else) at the path. */
  | 'absent'
  /** wmux's file, byte-for-byte what install would write. */
  | 'current'
  /** wmux's file, but for another bridge path or an older event set. */
  | 'stale'
  /** Something at the path that wmux did not write. Never touched. */
  | 'foreign'
  /** Unreadable or not JSON. Never touched. */
  | 'malformed'
  /** The flavour has no wired installer. */
  | 'unsupported';

/** Where a flavour's config directory came from. */
export type CompatHookConfigDirSource =
  /** The flavour's default directory under the user's home. */
  | 'home'
  /** The flavour's `configDirEnv` (Copilot's COPILOT_HOME). */
  | 'env';

export interface CompatHookConfigDir {
  dir: string;
  source: CompatHookConfigDirSource;
}

export interface CompatHookPaths {
  home: string;
  /** The shared bridge, copied to ~/.wmux/hooks/ so the path survives updates. */
  bridge: LifecycleAssetSpec;
  /** The native bridge, copied beside it for the same reason; null when this
   *  build ships none. */
  nativeHooks: LifecycleAssetSpec | null;
  /**
   * Each owned-file flavour's config directory, resolved ONCE from the
   * environment this run was given, so install, remove and status all agree
   * on the directory the CLI itself reads.
   */
  configDirs: Partial<Record<CompatHookFlavourId, CompatHookConfigDir>>;
  /** Each owned-module flavour's shipped module, or null when this build has
   *  none to copy. */
  moduleSources?: Partial<Record<CompatHookFlavourId, string | null>>;
  /** Each toml-hooks flavour's shipped entry point, or null when this build
   *  has none to copy. */
  entrySources?: Partial<Record<CompatHookFlavourId, string | null>>;
}

/**
 * The config directory a flavour's CLI reads: its env override when that is
 * set to a non-blank path (resolved against the cwd, as the CLI started from
 * the same shell would), else the default under `home`. Null for a flavour
 * with no owned-file installer.
 */
export function resolveCompatHookConfigDir(
  flavourId: CompatHookFlavourId,
  home: string,
  env: Readonly<Record<string, string | undefined>>,
): CompatHookConfigDir | null {
  const install = COMPAT_HOOK_FLAVOURS[flavourId].install;
  // A settings file wmux has not been cleared to edit (Gemini CLI) has none.
  if (!install || (install.strategy === 'settings-hooks-key' && !install.wired)) return null;
  const raw = install.configDirEnv ? env[install.configDirEnv] : undefined;
  // Grok takes $GROK_HOME verbatim when non-empty (xai-dirs); the others trim.
  const override = install.strategy === 'owned-groups-file' ? raw || undefined : raw?.trim();
  if (override) return { dir: path.resolve(override), source: 'env' };
  return { dir: path.join(home, ...install.configDir), source: 'home' };
}

/**
 * The native bridge to install, from two known roots only, since the installer
 * copies and runs what it finds. Both sit inside the roots where wmux-native
 * counts as wmux's own (#3129: below .wmux/, an app resources/ directory, or
 * core/<crate>/target/(debug|release)/):
 *   - a packaged app: resources/native-hooks/ beside the CLI bundle it runs
 *     from (resources/cli-bundle/);
 *   - a source checkout: core/wmux-native/target/release/, seen from the
 *     checkout root or from its dist/cli-bundle/.
 * dist/native-hooks/ (the forge stage) and target/<triple>/ (a cross build)
 * are build inputs, never runtime sources. No other directory is looked at.
 */
export function findNativeHooksSource(startDir: string, platform: NodeJS.Platform = process.platform): string | null {
  const exe = nativeHooksBasename(platform);
  const parent = path.dirname(startDir);
  const candidates: string[] = [];
  const inCliBundle = path.basename(startDir) === 'cli-bundle';
  const packaged = packagedNativeHooksSource(startDir, platform);
  if (packaged) candidates.push(packaged);
  const repo = inCliBundle && path.basename(parent) === 'dist' ? path.dirname(parent) : startDir;
  if (fs.existsSync(path.join(repo, 'core', 'wmux-native', 'Cargo.toml'))) {
    candidates.push(path.join(repo, 'core', 'wmux-native', 'target', 'release', exe));
  }
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? null;
}

/** The packaged root alone: `<resources>/native-hooks/<exe>` seen from the
 *  CLI bundle inside that resources directory, when it exists. */
export function packagedNativeHooksSource(cliBundleDir: string, platform: NodeJS.Platform = process.platform): string | null {
  const resources = path.dirname(cliBundleDir);
  if (path.basename(cliBundleDir) !== 'cli-bundle' || path.basename(resources).toLowerCase() !== 'resources') return null;
  const candidate = path.join(resources, 'native-hooks', nativeHooksBasename(platform));
  return fs.existsSync(candidate) ? candidate : null;
}

export function resolveCompatHookPaths(
  home: string,
  startDir: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): CompatHookPaths {
  const configDirs: Partial<Record<CompatHookFlavourId, CompatHookConfigDir>> = {};
  const moduleSources: Partial<Record<CompatHookFlavourId, string | null>> = {};
  const entrySources: Partial<Record<CompatHookFlavourId, string | null>> = {};
  for (const id of COMPAT_HOOK_FLAVOUR_IDS) {
    const resolved = resolveCompatHookConfigDir(id, home, env);
    if (resolved) configDirs[id] = resolved;
    const install = COMPAT_HOOK_FLAVOURS[id].install;
    if (install?.strategy === 'owned-module') {
      moduleSources[id] = findLifecycleAssetSourceFrom(startDir, install.moduleBasename, install.moduleSource);
    }
    if (install?.strategy === 'toml-hooks') {
      entrySources[id] = findLifecycleAssetSourceFrom(startDir, install.entryBasename, install.entrySource);
    }
  }
  const nativeSource = findNativeHooksSource(startDir);
  return {
    home,
    configDirs,
    moduleSources,
    entrySources,
    nativeHooks: nativeSource
      ? {
        sourcePath: nativeSource,
        destinationPath: path.join(home, '.wmux', 'hooks', nativeHooksBasename()),
        ownershipMarkers: [NATIVE_HOOKS_MARKER],
        // Runnable from the moment it appears: a hook may fire mid-refresh.
        mode: 0o700,
      }
      : null,
    bridge: {
      sourcePath: findLifecycleAssetSourceFrom(
        startDir,
        SHARED_HOOKS_BRIDGE_BASENAME,
        ['integrations', 'shared', 'bin', SHARED_HOOKS_BRIDGE_BASENAME],
      ),
      destinationPath: path.join(home, '.wmux', 'hooks', SHARED_HOOKS_BRIDGE_BASENAME),
      ownershipMarkers: [SHARED_HOOKS_BRIDGE_MARKER],
    },
  };
}

/** Where a flavour's wmux entry lives, or null when the flavour has no wired installer. */
export function compatHookConfigPath(
  flavourId: CompatHookFlavourId,
  paths: Pick<CompatHookPaths, 'configDirs'>,
): string | null {
  const install = COMPAT_HOOK_FLAVOURS[flavourId].install;
  const configDir = paths.configDirs[flavourId];
  if (!install || !configDir || (install.strategy === 'settings-hooks-key' && !install.wired)) return null;
  return path.join(configDir.dir, ...install.file);
}

/** The module copy of an owned-module flavour, as a lifecycle asset, or null. */
function compatHookModuleSpec(
  flavourId: CompatHookFlavourId,
  paths: Pick<CompatHookPaths, 'configDirs' | 'moduleSources'>,
): LifecycleAssetSpec | null {
  const install = COMPAT_HOOK_FLAVOURS[flavourId].install;
  const destinationPath = compatHookConfigPath(flavourId, paths);
  if (install?.strategy !== 'owned-module' || !destinationPath) return null;
  return { sourcePath: paths.moduleSources?.[flavourId] ?? null, destinationPath, ownershipMarkers: [install.marker] };
}

// ----- settings-hooks-key (Qwen Code) ---------------------------------------

type SettingsHooksInstall = Extract<NonNullable<(typeof COMPAT_HOOK_FLAVOURS)[CompatHookFlavourId]['install']>, { strategy: 'settings-hooks-key' }>;

function settingsHooksInstall(flavourId: CompatHookFlavourId): SettingsHooksInstall | null {
  const install = COMPAT_HOOK_FLAVOURS[flavourId].install;
  return install?.strategy === 'settings-hooks-key' ? install : null;
}

/** wmux's leaf for each event, or null when the bridge path has no quoting
 *  that survives every shell the CLI may use (compatHookShellCommand). */
function settingsLeafFor(flavourId: CompatHookFlavourId, bridgePath: string): ((event: string) => Record<string, unknown>) | null {
  const install = settingsHooksInstall(flavourId) as SettingsHooksInstall;
  if (install.register.some((event) => compatHookShellCommand(bridgePath, flavourId, event) === null)) return null;
  return (event) => jsonHookLeaf(compatHookShellCommand(bridgePath, flavourId, event) as string, install.timeout);
}

/** wmux's command is exactly the form compatHookShellCommand writes, for the
 *  shared bridge at any path, this flavour and one event name. */
function settingsOwned(flavourId: CompatHookFlavourId): (command: string) => boolean {
  const bridge = SHARED_HOOKS_BRIDGE_BASENAME.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`^node "[^"\\r\\n]*[\\\\/]${bridge}" ${flavourId} [A-Za-z]+$`);
  return (command) => re.test(command);
}

function inspectSettingsHooksConfig(flavourId: CompatHookFlavourId, configPath: string, bridgePath: string): CompatHookConfigState {
  const install = settingsHooksInstall(flavourId) as SettingsHooksInstall;
  const read = readOptionalText(configPath);
  if ('error' in read) return 'malformed';
  // An unquotable bridge path writes nothing, so nothing can be current.
  const leafFor = settingsLeafFor(flavourId, bridgePath) ?? (() => ({}));
  const states = inspectJsonHooks(read.text, install.register, leafFor, settingsOwned(flavourId), install.nonEventKeys);
  // A file wmux cannot parse (Qwen accepts comments) is malformed to wmux
  // only when it names the bridge: otherwise wmux never wrote there, and
  // uninstall or status must not call the user's own settings broken.
  if (!states) return read.text?.includes(SHARED_HOOKS_BRIDGE_BASENAME) ? 'malformed' : 'absent';
  const values = Object.values(states);
  if (values.every((v) => v === 'current')) return 'current';
  if (values.every((v) => v === 'absent')) return 'absent';
  return 'stale';
}

/** Apply a plan: write the edit, or report the lines to add by hand. */
function applyJsonPlan(configPath: string, plan: JsonHookPlan): { written: boolean; manualLines: readonly string[] | null; error: string | null } {
  if (plan.kind === 'manual') return { written: false, manualLines: plan.lines, error: null };
  if (plan.kind === 'malformed' || plan.text === null) return { written: false, manualLines: null, error: null };
  try {
    writeTextAtomic(configPath, plan.text, { keepBom: true });
  } catch (error) {
    return { written: false, manualLines: null, error: String(error) };
  }
  return { written: true, manualLines: null, error: null };
}

/** JSON text with `//` and block comments and trailing commas taken out
 *  (strings left intact), for READING a settings file the CLI accepts with
 *  comments. Never used to write one back. */
function withoutJsonComments(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j;
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
    } else if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end === -1 ? text.length : end + 1;
    } else {
      out += c;
    }
  }
  return out.replace(/,(\s*[}\]])/g, '$1');
}

/** The first of the flavour's off switches set to `false` in its settings
 *  file, as a dotted path (`hooksConfig.enabled`), or null. Comments are
 *  tolerated, since the CLI accepts them. Read only: wmux never flips the
 *  user's switch. */
function settingsHooksOff(flavourId: CompatHookFlavourId, configPath: string | null): string | null {
  const install = settingsHooksInstall(flavourId);
  if (!install || !configPath || install.offSwitches.length === 0) return null;
  const read = readOptionalText(configPath);
  if ('error' in read || read.text === null) return null;
  let root: unknown;
  try {
    root = JSON.parse(withoutJsonComments(read.text), safeReviver);
  } catch {
    return null;
  }
  for (const switchPath of install.offSwitches) {
    let value: unknown = root;
    for (const key of switchPath) value = value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>)[key] : undefined;
    if (value === false) return switchPath.join('.');
  }
  return null;
}

/** A settings-hooks-key entry runs `node` on the shared bridge. */
const SETTINGS_RUNS_NODE = 'hooks run `node <bridge>` through the CLI\'s shell';

// ----- owned-groups-file (Grok) --------------------------------------------

type GroupsInstall = Extract<NonNullable<(typeof COMPAT_HOOK_FLAVOURS)[CompatHookFlavourId]['install']>, { strategy: 'owned-groups-file' }>;

function groupsInstall(flavourId: CompatHookFlavourId): GroupsInstall | null {
  const install = COMPAT_HOOK_FLAVOURS[flavourId].install;
  return install?.strategy === 'owned-groups-file' ? install : null;
}

type GroupsLeaf = { type: 'command'; command: string; timeout: number };

/** wmux's whole file for an owned-groups-file flavour: one group per event,
 *  one command each, or null when the bridge path has no quoting that
 *  survives every shell (compatHookShellCommand). */
export function buildOwnedGroupsFile(
  flavourId: CompatHookFlavourId,
  bridgePath: string,
): { hooks: Record<string, Array<{ hooks: GroupsLeaf[] }>> } | null {
  const install = groupsInstall(flavourId);
  if (!install) throw new Error(`flavour ${flavourId} has no owned-groups-file installer`);
  const hooks: Record<string, Array<{ hooks: GroupsLeaf[] }>> = {};
  for (const event of install.register) {
    const command = compatHookShellCommand(bridgePath, flavourId, event);
    if (command === null) return null;
    hooks[event] = [{ hooks: [{ type: 'command', command, timeout: install.timeoutSec }] }];
  }
  return { hooks };
}

/** True when the file holds only `hooks`, every group only `hooks` (no
 *  matcher), and every leaf is exactly wmux's (`type`, `command`, `timeout`
 *  and nothing else, wmux's timeout, a command running the shared bridge for
 *  this flavour from any path). Anything else is the user's: one changed or
 *  foreign entry makes the whole file foreign, so a field the user added is
 *  never dropped by a refresh or deleted by remove. */
function isOwnedGroupsFile(parsed: unknown, flavourId: CompatHookFlavourId): boolean {
  const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
  if (!isObj(parsed) || Object.keys(parsed).some((k) => k !== 'hooks') || !isObj(parsed.hooks)) return false;
  const owned = settingsOwned(flavourId);
  const timeoutSec = (groupsInstall(flavourId) as GroupsInstall).timeoutSec;
  let leaves = 0;
  for (const groups of Object.values(parsed.hooks)) {
    if (!Array.isArray(groups)) return false;
    for (const group of groups) {
      if (!isObj(group) || Object.keys(group).some((k) => k !== 'hooks') || !Array.isArray(group.hooks)) return false;
      for (const leaf of group.hooks) {
        if (!isObj(leaf) || Object.keys(leaf).some((k) => k !== 'type' && k !== 'command' && k !== 'timeout')) return false;
        if (leaf.type !== 'command' || typeof leaf.command !== 'string' || !owned(leaf.command) || leaf.timeout !== timeoutSec) return false;
        leaves++;
      }
    }
  }
  return leaves > 0;
}

function inspectGroupsConfig(flavourId: CompatHookFlavourId, configPath: string, bridgePath: string): CompatHookConfigState {
  const read = readOptionalText(configPath);
  if ('error' in read) return 'malformed';
  if (read.text === null) return 'absent';
  let parsed: unknown;
  try {
    parsed = JSON.parse(read.text, safeReviver);
  } catch {
    return 'malformed';
  }
  if (!isOwnedGroupsFile(parsed, flavourId)) return 'foreign';
  return JSON.stringify(parsed) === JSON.stringify(buildOwnedGroupsFile(flavourId, bridgePath)) ? 'current' : 'stale';
}

// ----- toml-hooks (jcode) ---------------------------------------------------

type TomlHooksInstall = Extract<NonNullable<(typeof COMPAT_HOOK_FLAVOURS)[CompatHookFlavourId]['install']>, { strategy: 'toml-hooks' }>;

function tomlHooksInstall(flavourId: CompatHookFlavourId): TomlHooksInstall | null {
  const install = COMPAT_HOOK_FLAVOURS[flavourId].install;
  return install?.strategy === 'toml-hooks' ? install : null;
}

/** The entry point's copy beside the shared bridge in ~/.wmux/hooks/. */
function tomlEntrySpec(flavourId: CompatHookFlavourId, paths: Pick<CompatHookPaths, 'bridge' | 'entrySources'>): LifecycleAssetSpec | null {
  const install = tomlHooksInstall(flavourId);
  if (!install) return null;
  return {
    sourcePath: paths.entrySources?.[flavourId] ?? null,
    destinationPath: path.join(path.dirname(paths.bridge.destinationPath), install.entryBasename),
    ownershipMarkers: [install.marker],
  };
}

/**
 * The command wmux registers: `node "<entry>"`. jcode splits the line
 * shell-style (quotes, backslash escapes) and runs it without a shell, so the
 * path is quoted for spaces and written with forward slashes (a Windows
 * backslash would be read as an escape). Null for a path with a quote in it.
 */
export function tomlHookCommand(entryPath: string): string | null {
  const forward = entryPath.replace(/\\/g, '/');
  if (/["\r\n]/.test(forward)) return null;
  return `node "${forward}"`;
}

/** wmux's command is exactly the form tomlHookCommand writes, for an entry
 *  point of this basename at any path (an older home moves it). A user's own
 *  command that merely names the file (`logger wmux-jcode-bridge.mjs`) is not. */
function tomlOwned(flavourId: CompatHookFlavourId): (command: string) => boolean {
  const basename = tomlHooksInstall(flavourId)?.entryBasename;
  if (!basename) return () => false;
  const escaped = basename.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`^node "[^"\\r\\n]*/${escaped}"$`);
  return (command) => re.test(command);
}

function readOptionalText(file: string): { text: string | null } | { error: string } {
  try {
    // A BOM is not TOML; the write puts it back (keepBom).
    return { text: fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '') };
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return { text: null };
    return { error: String(error) };
  }
}

function inspectTomlHooksConfig(
  flavourId: CompatHookFlavourId,
  configPath: string,
  entryPath: string,
): CompatHookConfigState {
  const install = tomlHooksInstall(flavourId) as TomlHooksInstall;
  const read = readOptionalText(configPath);
  if ('error' in read) return 'malformed';
  const wanted = tomlHookCommand(entryPath);
  const states = inspectTomlHooks(read.text, install.register, wanted ?? '', tomlOwned(flavourId));
  if (!states) return 'malformed';
  const values = Object.values(states);
  if (values.every((v) => v === 'current')) return 'current';
  if (values.every((v) => v === 'absent')) return 'absent';
  return 'stale';
}

/** Apply a plan: write the edit, or report the lines to add by hand. */
function applyTomlPlan(configPath: string, plan: TomlHookPlan): { written: boolean; manualLines: readonly string[] | null; error: string | null } {
  if (plan.kind === 'manual') return { written: false, manualLines: plan.lines, error: null };
  if (plan.kind === 'malformed') return { written: false, manualLines: null, error: null };
  if (plan.text === null) return { written: false, manualLines: null, error: null };
  try {
    writeTextAtomic(configPath, plan.text, { keepBom: true });
  } catch (error) {
    return { written: false, manualLines: null, error: String(error) };
  }
  return { written: true, manualLines: null, error: null };
}

/** A module copy's asset state, in the config states the other strategy reports. */
function moduleConfigState(state: LifecycleAssetStatus['state']): CompatHookConfigState {
  switch (state) {
    case 'current': return 'current';
    case 'stale': return 'stale';
    case 'missing': return 'absent';
    case 'foreign': return 'foreign';
    // An unreadable copy, or no shipped module to compare it with.
    default: return 'malformed';
  }
}

interface ExecLeaf {
  type: 'command';
  exec: string;
  args: string[];
  timeoutSec: number;
}

/**
 * The owned hook file for a flavour, as plain data. Exec form: `node` (or the
 * native bridge, when `nativePath` names it) spawned with an argv and no shell,
 * so there is no quoting to get wrong under PowerShell, cmd or bash (#1882).
 * The event name rides in argv because not every dialect repeats it in the
 * payload.
 */
export function buildOwnedHookFile(
  flavourId: CompatHookFlavourId,
  bridgePath: string,
  nativePath: string | null = null,
): { version: 1; hooks: Record<string, ExecLeaf[]> } {
  const install = COMPAT_HOOK_FLAVOURS[flavourId].install;
  if (!install || install.strategy !== 'owned-file') {
    throw new Error(`flavour ${flavourId} has no owned-file installer`);
  }
  const hooks: Record<string, ExecLeaf[]> = {};
  for (const event of install.register) {
    hooks[event] = [{
      type: 'command',
      exec: nativePath ?? 'node',
      // The same argv for both: an older wmux recognises its entries by it.
      args: compatHookExecArgs(bridgePath, flavourId, event),
      timeoutSec: install.timeoutSec,
    }];
  }
  return { version: 1, hooks };
}

function safeReviver(key: string, value: unknown): unknown {
  if (key === '__proto__' || key === 'constructor' || key === 'prototype') return undefined;
  return value;
}

const basename = (p: string): string => path.basename(p.replace(/\\/g, '/'));

/** One entry wmux wrote: `<node | wmux-native> <shared bridge> <flavour> …`.
 *  The same rule every shipped wmux applies, so they agree on ownership. */
function isOwnedLeaf(leaf: unknown, flavourId: CompatHookFlavourId): boolean {
  const args = (leaf as { args?: unknown } | null)?.args;
  if (!Array.isArray(args) || typeof args[0] !== 'string') return false;
  return basename(args[0]) === SHARED_HOOKS_BRIDGE_BASENAME && args[1] === flavourId;
}

/**
 * True when every hook entry in `parsed` runs the shared bridge (Node or
 * native) for this flavour and nothing else is in the file. One foreign entry, or one key wmux
 * never writes, makes the whole file foreign: the user put something there.
 */
function isOwnedHookFile(parsed: unknown, flavourId: CompatHookFlavourId): boolean {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  const obj = parsed as Record<string, unknown>;
  if (Object.keys(obj).some((k) => k !== 'version' && k !== 'hooks')) return false;
  const hooks = obj.hooks;
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) return false;
  let leaves = 0;
  for (const entries of Object.values(hooks as Record<string, unknown>)) {
    if (!Array.isArray(entries)) return false;
    for (const leaf of entries) {
      if (!isOwnedLeaf(leaf, flavourId)) return false;
      leaves++;
    }
  }
  return leaves > 0;
}

/**
 * Whether a copy runs here: a noexec home, an application-control policy or a
 * foreign libc would fail every hook event where `node <bridge>` works. Every
 * build answers `--version` with the marker line, the oldest included.
 */
const NATIVE_HOOKS_PROBE: ProbeExpectation = { contains: NATIVE_HOOKS_MARKER };
const NATIVE_HOOKS_PROBE_KEY = expectationKey(NATIVE_HOOKS_PROBE);
const NATIVE_HOOKS_PROBE_TIMEOUT_MS = 5000;

/**
 * The installed native bridge the entries should run, or null for the Node
 * form, from a status of its copy. Never runs the binary: the copy is offered
 * when its bytes have a recorded pass. A copy with no verdict recorded counts
 * when it is the shipped one: a wmux before the record kept a copy only once
 * it ran.
 */
function activeNativeHooksPath(spec: LifecycleAssetSpec | null, native: LifecycleAssetStatus | null): string | null {
  if (!spec || !native || (native.state !== 'current' && native.state !== 'stale')) return null;
  const verdict = recordedVerdictOf(spec.destinationPath, path.dirname(spec.destinationPath), NATIVE_HOOKS_PROBE_KEY);
  if (verdict) return verdict === 'pass' ? spec.destinationPath : null;
  return native.state === 'current' ? spec.destinationPath : null;
}

/** One line on which command the entries run, and why; for `setup-hooks`. */
function describeNativeHooks(
  flavourId: CompatHookFlavourId,
  shipped: boolean,
  native: LifecycleAssetStatus | LifecycleAssetInstallOutcome | null,
  active: string | null,
): string {
  const node = 'hooks run `node <bridge>`';
  const install = `wmux setup-hooks --agent ${flavourId}`;
  if (!shipped || !native) return `native hook bridge: not shipped with this build; ${node}`;
  const action = 'action' in native ? native.action : 'none';
  if (active && native.state === 'current') {
    return action === 'none'
      ? `native hook bridge: ${active} (up to date); hooks run it`
      : `native hook bridge: ${action} → ${active}; hooks run it`;
  }
  if (active) {
    // The copy in place runs; the shipped one did not replace it.
    return native.error
      ? `native hook bridge: ${active} kept (${native.error}); hooks run it`
      : `native hook bridge: ${active} is stale but runs (re-run \`${install}\`, with --reprobe if the new build failed its check); hooks run it`;
  }
  switch (native.state) {
    case 'current':
      // The shipped bytes, recorded as not running here.
      return `native hook bridge: not used (${native.destinationPath} did not run here when checked; \`${install} --reprobe\` checks again); ${node}`;
    case 'missing':
      return `native hook bridge: not installed (${native.destinationPath}); ${node}`;
    case 'stale':
      return `native hook bridge: ${native.destinationPath} is stale (re-run \`${install}\`); ${node}`;
    case 'foreign':
      return `native hook bridge: not used (${native.destinationPath} is not wmux-owned; left untouched); ${node}`;
    default:
      return `native hook bridge: not used (${native.error ?? native.state}); ${node}`;
  }
}

export function inspectCompatHookConfig(
  flavourId: CompatHookFlavourId,
  paths: Pick<CompatHookPaths, 'configDirs' | 'moduleSources'>,
  bridgePath: string,
  nativePath: string | null = null,
): { state: CompatHookConfigState; configPath: string | null } {
  const configPath = compatHookConfigPath(flavourId, paths);
  if (!configPath) return { state: 'unsupported', configPath: null };
  if (settingsHooksInstall(flavourId)) return { state: inspectSettingsHooksConfig(flavourId, configPath, bridgePath), configPath };
  if (groupsInstall(flavourId)) return { state: inspectGroupsConfig(flavourId, configPath, bridgePath), configPath };
  const toml = tomlHooksInstall(flavourId);
  if (toml) {
    const entry = path.join(path.dirname(bridgePath), toml.entryBasename);
    return { state: inspectTomlHooksConfig(flavourId, configPath, entry), configPath };
  }
  const moduleSpec = compatHookModuleSpec(flavourId, paths);
  if (moduleSpec) {
    const asset = inspectLifecycleAsset(moduleSpec);
    // With no shipped module to compare against, a wmux copy is still wmux's;
    // and a copy that differs is wmux's only by its first line.
    if (asset.state === 'source-missing' || asset.state === 'stale') {
      return { state: inspectOwnedModuleWithoutSource(moduleSpec), configPath };
    }
    return { state: moduleConfigState(asset.state), configPath };
  }
  let raw: string;
  try {
    raw = fs.readFileSync(configPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return { state: 'absent', configPath };
    return { state: 'malformed', configPath };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw, safeReviver);
  } catch {
    return { state: 'malformed', configPath };
  }
  if (!isOwnedHookFile(parsed, flavourId)) return { state: 'foreign', configPath };
  const wanted = JSON.stringify(buildOwnedHookFile(flavourId, bridgePath, nativePath));
  return { state: JSON.stringify(parsed) === wanted ? 'current' : 'stale', configPath };
}

/** A module is wmux's when its first line is a wmux marker comment; a
 *  user's own module that merely mentions the marker elsewhere is not. */
function ownsByFirstLine(text: string, markers: readonly string[]): boolean {
  const first = text.replace(/^\uFEFF/, '').split(/\r?\n/, 1)[0].trim();
  return markers.some((marker) => first === `// ${marker}`);
}

/** A module copy judged by its marker alone (no shipped source to compare). */
function inspectOwnedModuleWithoutSource(spec: LifecycleAssetSpec): CompatHookConfigState {
  let text: string;
  try {
    text = fs.readFileSync(spec.destinationPath, 'utf8');
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'absent' : 'malformed';
  }
  return ownsByFirstLine(text, spec.ownershipMarkers) ? 'stale' : 'foreign';
}

/** `node <bridge>` is the only form an omp-style module runs. */
const MODULE_RUNS_NODE = 'the extension runs `node <bridge>`';

/** A toml-hooks entry runs `node` on its entry point, which loads the bridge. */
const TOML_RUNS_NODE = 'hooks run `node <entry point>`, which loads the shared bridge';

export interface CompatHookInstallOutcome {
  ok: boolean;
  flavour: CompatHookFlavourId;
  bridge: LifecycleAssetInstallOutcome;
  /** The native bridge copy: null when this build ships none, or when the
   *  run stopped before it (foreign config, bridge not installed). */
  native: LifecycleAssetInstallOutcome | null;
  /** Which command the entries run and why, or null when nothing was decided. */
  nativeSummary: string | null;
  configPath: string | null;
  /** State BEFORE this run. */
  before: CompatHookConfigState;
  action: 'none' | 'installed' | 'refreshed';
  error: string | null;
  /** toml-hooks: the file could not be edited safely, so nothing was written;
   *  these lines belong under its `[hooks]` table. */
  manualLines?: readonly string[];
  /** settings-hooks-key: the CLI's own switch that turns its hooks off
   *  (`hooksConfig.enabled`), when it is set to false. Left as it is. */
  hooksOff?: string;
}

export interface CompatHookInstallOptions {
  /** Run the copy's check again even when its bytes were judged before
   *  (`wmux setup-hooks --reprobe`). */
  reprobe?: boolean;
}

/**
 * Install the native bridge when this build ships one: the new bytes are
 * staged and run before they take the copy's name, under the lock of
 * ~/.wmux/hooks (see probedNative). A refresh whose bytes do not run here
 * leaves the copy in place, which is still offered when it ran before; with
 * nothing that runs, or a foreign file in the way, the entries stay on Node.
 */
async function installNativeHooks(
  spec: LifecycleAssetSpec | null,
  opts: CompatHookInstallOptions,
): Promise<{ outcome: LifecycleAssetInstallOutcome; active: string | null } | null> {
  if (!spec) return null;
  const before = inspectLifecycleAsset(spec);
  let probed = false;
  // What the probe said of the copy in place, when it ran that one.
  const inPlace: { verdict?: ProbeVerdict } = {};
  const result = await prepareProbedNative({
    sourcePath: spec.sourcePath,
    destinationPath: spec.destinationPath,
    recordDir: path.dirname(spec.destinationPath),
    line: NATIVE_HOOKS_PROBE_KEY,
    probe: async (binary) => {
      probed = true;
      const verdict = await runProbe(binary, ['--version'], NATIVE_HOOKS_PROBE, NATIVE_HOOKS_PROBE_TIMEOUT_MS);
      if (binary === spec.destinationPath) inPlace.verdict = verdict;
      return verdict;
    },
    ownershipMarkers: spec.ownershipMarkers,
    mode: spec.mode,
    reprobe: opts.reprobe,
  });
  const after = inspectLifecycleAsset(spec);
  // Nothing offered without a probe (the lock held elsewhere) proved nothing:
  // the copy in place is then judged as status judges it. Once a probe ran
  // and did not pass, even one that proved nothing (a copy that could not be
  // started), only a recorded pass, which prepareProbedNative already offers,
  // keeps the entries native.
  const active = result.binary ?? (probed ? null : activeNativeHooksPath(spec, after));
  if (active && after.state === 'current') {
    const action = before.state === 'missing' ? 'installed' : before.state === 'current' ? 'none' : 'refreshed';
    return { outcome: { ...after, action }, active };
  }
  if (active) return { outcome: { ...after, state: 'stale', error: result.reason ?? null, action: 'none' }, active };
  if (after.state === 'foreign' || after.state === 'source-missing') return { outcome: { ...after, action: 'none' }, active: null };
  removeUnprovenCopy(spec, inPlace.verdict);
  return { outcome: { ...after, state: 'error', error: result.reason ?? after.error, action: 'none' }, active: null };
}

/**
 * The entries go to Node after this run failed to run the copy in place (it
 * could not start, or gave no answer), and no pass is recorded for it: the
 * copy is removed, best effort, as before the probed install. Status then
 * reads it as not installed, not as the copy the hooks run, and the next
 * install stages and probes a fresh one, so a fixed home or a finished scan
 * recovers on its own. A copy recorded as failing is kept: status reads it.
 */
function removeUnprovenCopy(spec: LifecycleAssetSpec, verdict: ProbeVerdict | undefined): void {
  if (verdict !== 'unstartable' && verdict !== 'timeout') return;
  const dest = spec.destinationPath;
  if (recordedVerdictOf(dest, path.dirname(dest), NATIVE_HOOKS_PROBE_KEY) !== undefined) return;
  try {
    // Only the bytes this run probed (the shipped ones): another install may
    // have put a copy that passed there since.
    if (!spec.sourcePath || !fs.readFileSync(dest).equals(fs.readFileSync(spec.sourcePath))) return;
    fs.unlinkSync(dest);
  } catch { /* left: status reads it, the next install probes it */ }
}

/**
 * Copy the shared bridge (and the native one, when shipped) to ~/.wmux/hooks/
 * and write the flavour's owned hook file pointing at it. Never overwrites a
 * foreign or malformed file.
 */
export async function installCompatHooks(
  flavourId: CompatHookFlavourId,
  paths: CompatHookPaths,
  opts: CompatHookInstallOptions = {},
): Promise<CompatHookInstallOutcome> {
  const configPath = compatHookConfigPath(flavourId, paths);
  const bridgeDest = paths.bridge.destinationPath;
  const stopped = { flavour: flavourId, configPath, native: null, nativeSummary: null, action: 'none' as const };
  if (!configPath) {
    const bridge: LifecycleAssetInstallOutcome = { ...inspectLifecycleAsset(paths.bridge), action: 'none' };
    return { ...stopped, ok: false, bridge, before: 'unsupported', error: null };
  }
  const settings = settingsHooksInstall(flavourId);
  if (settings) {
    const before = inspectCompatHookConfig(flavourId, paths, bridgeDest).state;
    const leafFor = settingsLeafFor(flavourId, bridgeDest);
    const read = readOptionalText(configPath);
    const unchanged = { ...stopped, ok: false, before };
    if (!leafFor) return { ...unchanged, bridge: { ...inspectLifecycleAsset(paths.bridge), action: 'none' }, error: `no safe command line for ${bridgeDest}` };
    if ('error' in read) return { ...unchanged, bridge: { ...inspectLifecycleAsset(paths.bridge), action: 'none' }, error: read.error };
    if (read.text === null && !settings.createIfMissing && !fs.existsSync(path.dirname(configPath))) {
      // The CLI has never run here: nothing to hook into yet.
      return { ...unchanged, bridge: { ...inspectLifecycleAsset(paths.bridge), action: 'none' }, error: `${path.dirname(configPath)} not found; start ${flavourId} once, then run this again` };
    }
    const plan = planJsonHooksInstall(read.text, settings.register, leafFor, settingsOwned(flavourId), settings.nonEventKeys);
    if (plan.kind === 'manual') {
      // The user's file stays as it is. The bridge the printed entries run is
      // still copied into wmux's own folder, so pasting them works.
      const bridge = installLifecycleAsset(paths.bridge);
      if (bridge.state !== 'current') return { ...unchanged, bridge, error: bridge.error };
      const hooksOff = settingsHooksOff(flavourId, configPath);
      return { ...unchanged, bridge, error: null, manualLines: plan.lines, ...(hooksOff ? { hooksOff } : {}) };
    }
    const bridge = installLifecycleAsset(paths.bridge);
    if (bridge.state !== 'current') return { ...unchanged, bridge, error: bridge.error };
    const base = { ...stopped, nativeSummary: SETTINGS_RUNS_NODE, bridge, before };
    const applied = applyJsonPlan(configPath, plan);
    if (applied.error) return { ...base, ok: false, error: applied.error };
    const hooksOff = settingsHooksOff(flavourId, configPath);
    return { ...base, ok: true, action: applied.written ? (before === 'absent' ? 'installed' : 'refreshed') : 'none', error: null, ...(hooksOff ? { hooksOff } : {}) };
  }
  if (groupsInstall(flavourId)) {
    const { state: before } = inspectCompatHookConfig(flavourId, paths, bridgeDest);
    const unchanged = { ...stopped, ok: false, before };
    if (before === 'foreign' || before === 'malformed') return { ...unchanged, bridge: { ...inspectLifecycleAsset(paths.bridge), action: 'none' }, error: null };
    const file = buildOwnedGroupsFile(flavourId, bridgeDest);
    if (!file) return { ...unchanged, bridge: { ...inspectLifecycleAsset(paths.bridge), action: 'none' }, error: `no safe command line for ${bridgeDest}` };
    const bridge = installLifecycleAsset(paths.bridge);
    if (bridge.state !== 'current') return { ...unchanged, bridge, error: bridge.error };
    const base = { ...stopped, nativeSummary: SETTINGS_RUNS_NODE, bridge, before };
    if (before === 'current') return { ...base, ok: true, error: null };
    try {
      writeJsonAtomic(configPath, file);
    } catch (error) {
      return { ...base, ok: false, error: String(error) };
    }
    return { ...base, ok: true, action: before === 'absent' ? 'installed' : 'refreshed', error: null };
  }
  // A file wmux will not touch is decided before anything is copied or run;
  // ownership does not depend on which command form the entries use.
  const { state: owned } = inspectCompatHookConfig(flavourId, paths, bridgeDest);
  if (owned === 'foreign' || owned === 'malformed') {
    const bridge: LifecycleAssetInstallOutcome = { ...inspectLifecycleAsset(paths.bridge), action: 'none' };
    return { ...stopped, ok: false, bridge, before: owned, error: null };
  }
  const bridge = installLifecycleAsset(paths.bridge);
  if (bridge.state !== 'current') {
    // A config pointing at a bridge that is not there would spawn `node` on a
    // missing file for every event. Write nothing.
    return { ...stopped, ok: false, bridge, before: owned, error: bridge.error };
  }
  const entrySpec = tomlEntrySpec(flavourId, paths);
  if (entrySpec) {
    const base = { flavour: flavourId, configPath, native: null, nativeSummary: TOML_RUNS_NODE, bridge, before: owned };
    const command = tomlHookCommand(entrySpec.destinationPath);
    if (!command) return { ...base, ok: false, action: 'none', error: `no safe command line for ${entrySpec.destinationPath}` };
    const copied = installLifecycleAsset(entrySpec);
    if (copied.state !== 'current') return { ...base, ok: false, action: 'none', error: copied.error ?? `entry point ${copied.state}` };
    const read = readOptionalText(configPath);
    if ('error' in read) return { ...base, ok: false, action: 'none', error: read.error };
    const install = tomlHooksInstall(flavourId) as TomlHooksInstall;
    const applied = applyTomlPlan(configPath, planTomlHooksInstall(read.text, install.register, command, tomlOwned(flavourId)));
    if (applied.manualLines) return { ...base, ok: false, action: 'none', error: null, manualLines: applied.manualLines };
    if (applied.error) return { ...base, ok: false, action: 'none', error: applied.error };
    return { ...base, ok: true, action: applied.written ? (owned === 'absent' ? 'installed' : 'refreshed') : 'none', error: null };
  }
  const moduleSpec = compatHookModuleSpec(flavourId, paths);
  if (moduleSpec) {
    const copied = installLifecycleAsset(moduleSpec);
    const base = { flavour: flavourId, configPath, native: null, nativeSummary: MODULE_RUNS_NODE, bridge, before: owned };
    if (copied.state !== 'current') return { ...base, ok: false, action: 'none', error: copied.error ?? `extension module ${copied.state}` };
    return { ...base, ok: true, action: copied.action, error: null };
  }
  const installed = await installNativeHooks(paths.nativeHooks, opts);
  const native = installed?.outcome ?? null;
  const nativePath = installed?.active ?? null;
  const nativeSummary = describeNativeHooks(flavourId, !!paths.nativeHooks, native, nativePath);
  const base = { flavour: flavourId, configPath, native, nativeSummary, bridge };
  const { state: before } = inspectCompatHookConfig(flavourId, paths, bridgeDest, nativePath);
  if (before === 'current') return { ...base, ok: true, before, action: 'none', error: null };
  try {
    writeJsonAtomic(configPath, buildOwnedHookFile(flavourId, bridgeDest, nativePath));
  } catch (error) {
    return { ...base, ok: false, before, action: 'none', error: String(error) };
  }
  return { ...base, ok: true, before, action: before === 'absent' ? 'installed' : 'refreshed', error: null };
}

export interface CompatHookRemoveOutcome {
  ok: boolean;
  flavour: CompatHookFlavourId;
  configPath: string | null;
  before: CompatHookConfigState;
  removed: boolean;
  error: string | null;
  /** toml-hooks: the lines to take out by hand, when the file could not be
   *  edited safely (nothing was written). */
  manualLines?: readonly string[];
}

/**
 * Delete the flavour's owned hook file. A foreign or malformed file is left in
 * place. The shared bridge copy stays: other flavours may run it.
 */
export function removeCompatHooks(flavourId: CompatHookFlavourId, paths: CompatHookPaths): CompatHookRemoveOutcome {
  const native = paths.nativeHooks ? inspectLifecycleAsset(paths.nativeHooks) : null;
  const { state: before, configPath } = inspectCompatHookConfig(
    flavourId, paths, paths.bridge.destinationPath, activeNativeHooksPath(paths.nativeHooks, native),
  );
  const base = { flavour: flavourId, configPath, before };
  if (before !== 'current' && before !== 'stale') {
    return { ...base, ok: before !== 'unsupported', removed: false, error: null };
  }
  const settings = settingsHooksInstall(flavourId);
  if (settings) {
    // Only wmux's leaves leave the file; the user's hooks and keys stay.
    const read = readOptionalText(configPath as string);
    if ('error' in read) return { ...base, ok: false, removed: false, error: read.error };
    const applied = applyJsonPlan(configPath as string, planJsonHooksRemove(read.text, settings.register, settingsOwned(flavourId), settings.nonEventKeys));
    return { ...base, ok: !applied.error, removed: applied.written, error: applied.error };
  }
  const install = tomlHooksInstall(flavourId);
  if (install) {
    // Only wmux's commands leave the file; the entry point copy stays, like
    // the shared bridge (a jcode started before the edit may still run it).
    const read = readOptionalText(configPath as string);
    if ('error' in read) return { ...base, ok: false, removed: false, error: read.error };
    const owned = tomlOwned(flavourId);
    const plan = planTomlHooksRemove(read.text, install.register, owned);
    const applied = applyTomlPlan(configPath as string, plan);
    if (applied.manualLines) {
      const lines = install.register.map((k) => `${k}: remove the command running ${install.entryBasename}`);
      return { ...base, ok: false, removed: false, error: null, manualLines: lines };
    }
    return { ...base, ok: !applied.error, removed: applied.written, error: applied.error };
  }
  try {
    fs.unlinkSync(configPath as string);
  } catch (error) {
    return { ...base, ok: false, removed: false, error: String(error) };
  }
  return { ...base, ok: true, removed: true, error: null };
}

export interface CompatHookStatus {
  flavour: CompatHookFlavourId;
  verified: 'live' | 'docs';
  bridge: LifecycleAssetStatus;
  /** The native bridge copy, or null when this build ships none. */
  native: LifecycleAssetStatus | null;
  /** Which command the entries run and why. */
  nativeSummary: string;
  configPath: string | null;
  /** Whether `configPath` came from the CLI's env override (COPILOT_HOME) or the
   *  default under the home directory. Null when the flavour has no installer. */
  configDirSource: CompatHookConfigDirSource | null;
  config: CompatHookConfigState;
  /** toml-hooks: the entry point copy beside the bridge. */
  entry?: LifecycleAssetStatus;
  /** settings-hooks-key: the CLI's own switch that turns its hooks off, when
   *  it is set to false. */
  hooksOff?: string;
}

export function statusCompatHooks(flavourId: CompatHookFlavourId, paths: CompatHookPaths): CompatHookStatus {
  // Read once, never run: status must not spawn the binary.
  const native = paths.nativeHooks ? inspectLifecycleAsset(paths.nativeHooks) : null;
  const active = activeNativeHooksPath(paths.nativeHooks, native);
  const inspected = inspectCompatHookConfig(flavourId, paths, paths.bridge.destinationPath, active);
  const { configPath } = inspected;
  // The config's commands run the entry point copy: a missing or stale copy
  // makes a written config stale too.
  const entrySpec = tomlEntrySpec(flavourId, paths);
  const entry = entrySpec ? inspectLifecycleAsset(entrySpec) : undefined;
  const state = entry && entry.state !== 'current' && (inspected.state === 'current' || inspected.state === 'stale')
    ? 'stale'
    : inspected.state;
  const hooksOff = settingsHooksOff(flavourId, configPath);
  return {
    flavour: flavourId,
    ...(entry ? { entry } : {}),
    ...(hooksOff ? { hooksOff } : {}),
    verified: COMPAT_HOOK_FLAVOURS[flavourId].verified,
    bridge: inspectLifecycleAsset(paths.bridge),
    native,
    nativeSummary: settingsHooksInstall(flavourId) || groupsInstall(flavourId)
      ? SETTINGS_RUNS_NODE
      : tomlHooksInstall(flavourId)
      ? TOML_RUNS_NODE
      : compatHookModuleSpec(flavourId, paths)
      ? MODULE_RUNS_NODE
      : describeNativeHooks(flavourId, !!paths.nativeHooks, native, active),
    configPath,
    configDirSource: paths.configDirs[flavourId]?.source ?? null,
    config: state,
  };
}
