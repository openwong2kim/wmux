import { openCodeTerminalChatIntegration } from '../../shared/openCodeTerminalChatIntegration';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runCli } from '../../shared/runCli';
import { writeJsonAtomic } from '../../shared/settingsFile';
import { stripBom } from '../../shared/stripBom';
import { dataSuffix } from '../../shared/constants';
import { FANOUT_WORKER_ALLOWED_TOOLS } from '../../shared/workerLaunch';
import { claudeConfigTargets, envClaudeConfigDir, type ClaudeConfigTarget } from '../../shared/claudeConfigTargets';
import { NATIVE_HOOKS_MARKER } from '../../shared/hooks/hookFlavours';
import {
  CLAUDE_KILL_SWITCH_FILE,
  claudeHookCopyPath,
  claudeNativeAvailable,
  isPackagedBridge,
  judgeClaudeCopy,
  packagedClaudeNativeSource,
  prepareClaudeNative,
  readClaudeRuntime,
  readExecRefusal,
  recordExecRefusal,
  writeClaudeRuntime,
  type ClaudeHookRuntime,
  type ClaudeNativePlan,
} from '../../shared/hooks/claudeNativeHook';
import { claudeInstalls } from '../../main/claude/resolveClaudeExecutable';
import { probeClaudeExecutable } from '../../main/factory/claudeProbe';

/**
 * `wmux setup-hooks` — install the wmux ↔ Claude Code hook bridge directly into
 * Claude Code's user settings (`~/.claude/settings.json`), WITHOUT requiring the
 * `/plugin marketplace add` flow. This is the plugin-LESS alternative to the
 * `wmux-claude-integration` Claude Code plugin: same 4 hook events, same proven
 * bridge script, but registered by editing settings.json instead of installing a
 * marketplace plugin.
 *
 * Why settings.json + a stable bridge path (NOT the install dir):
 *   Squirrel.Windows installs wmux into versioned `app-x.y.z` directories that
 *   change on every update. A hook command pointing into the install dir would
 *   break the moment the app updates. So we copy the bridge to a stable location
 *   under `~/.wmux/hooks/` and reference THAT path from settings.json — it
 *   survives app updates, and every `setup-hooks` run refreshes the copy so the
 *   bridge stays in sync with the installed app.
 *
 * Style mirrors `src/cli/commands/mcp.ts`: atomic tmp+rename writes,
 * prototype-pollution-safe JSON.parse reviver, findScript() upward-walk asset
 * discovery, and RegisterOutcome-style result objects.
 */

const HELP_TEXT = `
wmux setup-hooks — install official CLI lifecycle integrations

USAGE
  wmux setup-hooks [--remove | --status] [--signals-only | --with-gate] [--json]
  wmux setup-hooks [--runtime node|native] [--native-from <path>] [--reprobe]
  wmux setup-hooks --wsl [<distro>] [--uninstall] [--json]

ACTIONS (mutually exclusive; default = install)
  (default)    Install or refresh Claude Code hooks, the Codex notify bridge,
               the Codex hooks bridge (config.toml [[hooks.*]] block; requires
               codex-cli >= 0.141.0 and STILL needs you to approve the hooks
               inside Codex — written ≠ installed), and the OpenCode lifecycle
               plugin. Existing foreign hooks, notify commands, and plugin
               files are never overwritten.
               Re-running KEEPS the hook profile already on disk.
  --remove     Remove only wmux-owned Claude hook entries (legacy behavior;
               Codex/OpenCode files and foreign configuration are untouched).
  --status     Report Claude, Codex, and OpenCode lifecycle integration status.
               For Codex hooks this includes the trust verdict: WRITTEN (block
               in place, Codex silently runs nothing until you approve it) vs
               ACTIVE (the bridge has actually fired).

CLAUDE CODE FOLDERS
  Claude hooks go to every folder a claude can run with: $CLAUDE_CONFIG_DIR
  when it is set (else ~/.claude), and each Claude account added in wmux.
  With CLAUDE_CONFIG_DIR set, ~/.claude is kept current only if it already
  has wmux hooks; --remove and --status cover it whenever it exists.

HOOK COMMAND (install only)
  Where wmux ships its native hook binary, the Claude hooks run a copy of it,
  ~/.wmux/hooks/wmux-claude-hook (.exe on Windows), once its self-test passes;
  otherwise they run \`node\` on the bridge. On Windows the entries start the
  copy without a shell, which needs Claude Code 2.1.139 or later; with an
  older one installed they stay on node.
  --runtime node|native
               Keep the hooks on node (or go back to the copy) from now on,
               and the Codex entries with them. Codex hooks that already work
               stay as they are: Codex would ask you to approve changed ones.
               Recorded in ~/.wmux/hooks/claude-runtime; only an installed
               wmux's CLI changes it. To turn native runs off at once without
               an install: touch ~/.wmux/hooks/native-disabled.
  --native-from <path>
               Copy this wmux-native build instead of the shipped one (a
               checkout's core/wmux-native/target/release/wmux-native). The
               installed app puts its own build back when it next starts.
  --reprobe    Run the copy's self-test again even for a build already judged.

HOOK PROFILE (install only; mutually exclusive)
  --signals-only  Install the lifecycle signals and the approval card WITHOUT
                  the wide PreToolUse permission gate. Nothing wmux owns then
                  runs per tool call, so the agent pays no hook cost between
                  turns — at the price of remote approvals, which stop working
                  until the gate is added back.
  --with-gate     Install the full profile, gate included (the default for a
                  fresh install). Use this to undo --signals-only.

OTHER AGENTS (opt-in; touches only that CLI's hook config)
  --agent copilot  Install, --remove or --status the shared Claude-compatible
                   hook bridge for GitHub Copilot CLI: wmux writes its own
                   ~/.copilot/hooks/wmux.json ($COPILOT_HOME/hooks/wmux.json
                   when COPILOT_HOME is set; run it with the same COPILOT_HOME
                   Copilot uses) and never edits your settings.
  --agent omp      The same for Oh My Pi: wmux copies its own extension to
                   ~/.omp/agent/extensions/wmux.js
                   ($PI_CODING_AGENT_DIR/extensions/wmux.js when set); it
                   runs the shared bridge on omp's lifecycle events.
  --agent jcode    The same for jcode: wmux adds its command to the
                   session_start, turn_start, turn_end and session_end keys of
                   [hooks] in ~/.jcode/config.toml ($JCODE_HOME/config.toml
                   when set), next to your own. A file it cannot edit without
                   losing comments is left alone, and the lines are printed.
  --agent qwen     The same for Qwen Code: wmux adds one hook named "wmux"
                   to the SessionStart, UserPromptSubmit, Stop, StopFailure and
                   PermissionRequest keys of "hooks" in ~/.qwen/settings.json,
                   next to your own, and --remove takes out only those. A file
                   that is not plain JSON (comments, trailing commas) is left
                   alone, and the entries are printed. Set up from Qwen Code's
                   documentation; not yet checked against a running Qwen Code.
  --agent gemini   The same for Gemini CLI, in ~/.gemini/settings.json: one
                   hook named "wmux" on SessionStart, BeforeAgent, AfterAgent,
                   Notification and SessionEnd. Needs ~/.gemini (run Gemini CLI
                   once first). If "hooksConfig.enabled" (or, before 0.26,
                   "hooks.enabled") is false, Gemini runs no hooks; wmux says so
                   and leaves the switch to you. Set up from Gemini CLI's
                   documentation; not yet checked against a running Gemini CLI.
  --agent grok     The same for Grok: wmux writes its own
                   ~/.grok/hooks/wmux.json ($GROK_HOME/hooks/wmux.json when
                   GROK_HOME is set) and never edits your other hook files.
                   While it is installed, wmux's Claude Code hooks (which Grok
                   also runs) stay quiet in Grok, so a Grok pane reports as
                   Grok. Hooks load on grok 1.0.0+; an Esc-cancelled turn
                   reports done only on 1.0.3+. Set up from Grok's source and
                   documentation; not yet checked against a running Grok.
  --reprobe        With --agent, on install: run the native hook bridge's
                   check again for a build already recorded as failing it (or
                   passing it). If the copy cannot be started at all (a home
                   turned noexec), the hooks go back to node and its old pass
                   is forgotten, so later installs check it again; a check
                   that times out leaves the recorded verdict as it was.

WSL (opt-in; touches only that distribution's Claude settings)
  --wsl [<distro>] [--uninstall]
                   Report Claude Code sessions started in WSL outside wmux:
                   merge the wmux hooks into the distribution's Claude
                   settings ($CLAUDE_CONFIG_DIR/settings.json, else
                   ~/.claude/settings.json; default distribution when <distro>
                   is omitted). Your own entries are kept, a re-run changes
                   nothing, and --uninstall removes only the wmux entries.

GLOBAL FLAGS
  --json       Output raw JSON (useful for scripting).
`.trimStart();

/** Claude Code hook events wmux owns at matcher:'' (mirrors hooks.json). These
 *  fire at turn boundaries, never per tool call.
 *
 *  `UserPromptSubmit` is the turn START, and it is what makes a pane's
 *  `running` state hook-driven instead of a byte-rate guess. It is compatible
 *  with the 2026-07-13 decision that removed the matcher:'' PostToolUse hook:
 *  that removal was about a ~110 ms node bridge PER TOOL CALL, and
 *  UserPromptSubmit fires exactly ONCE per turn — the same cost class as Stop,
 *  which has always been installed.
 *
 *  `StopFailure` is the other half of that turn: Claude Code fires it INSTEAD
 *  of `Stop` when the turn ends on an API error, so a pane the turn-start hook
 *  lit had no turn-end signal at all on that path and kept its amber dot until
 *  the agent process died. Same once-per-turn cost class.
 *
 *  `SessionEnd` fires once when a session closes. It ends a session running
 *  outside wmux where no process can be checked (Linux, Windows). */
const HOOK_EVENTS = ['Stop', 'StopFailure', 'SubagentStop', 'SessionStart', 'SessionEnd', 'UserPromptSubmit'] as const;

/**
 * AskUserQuestion-scoped hook pair that drives the in-app approval card:
 *   PreToolUse  → card created  (agent.awaiting_input)
 *   PostToolUse → card expired   (agent.input_answered, on tool name alone)
 * Both are scoped to the AskUserQuestion matcher so they fire ONCE per
 * question, not on every tool call. The 2026-07-13 PostToolUse removal was
 * about a matcher:'' cost — a ~110ms node bridge per tool call feeding the
 * fleet "running" dot, which the daemon's byte-based ActivityMonitor now
 * drives for free. The approval card has no such replacement, so it gets its
 * own scoped pair. This closes #781: the plugin path (hooks.json) installed
 * these but the CLI (plugin-less) path did not, so the approval inbox silently
 * died for plugin-less users — `setup-hooks` even wiped a hand-registered
 * PreToolUse that pointed at our own bridge (isWmuxGroup match). */
const ASK_QUESTION_MATCHER = 'AskUserQuestion';
const ASK_QUESTION_HOOKS = [
  { event: 'PreToolUse', matcher: ASK_QUESTION_MATCHER },
  { event: 'PostToolUse', matcher: ASK_QUESTION_MATCHER },
] as const;

type HookEvent =
  | (typeof HOOK_EVENTS)[number]
  | (typeof ASK_QUESTION_HOOKS)[number]['event']
  | 'PreToolUse' // #783 — permission gate adds a wide PreToolUse
  | 'PermissionRequest'
  | 'Notification'
  | 'Interrupt';

/**
 * #783 — the permission-gate hook. A WIDE PreToolUse matcher (every tool) that
 * invokes the bridge with `--permission-gate`. The daemon decides gate vs
 * pass-through based on the `gatedTools` config slice, so this matcher never
 * needs editing — only the config does (`wmux gate --add/--remove`). Separate
 * from the AskUserQuestion PreToolUse above (different argv mode, different
 * signal kind, different resolution path — see CRITICAL 1 in the plan).
 */
const PERMISSION_GATE_SPEC = {
  event: 'PreToolUse' as const,
  matcher: '',
  extraArgs: '--permission-gate',
};

/**
 * Claude Code's own permission dialog (`Do you want to proceed?`). Fires once
 * per dialog — a human-paced event, not a per-tool-call cost — and the bridge
 * maps it to `agent.awaiting_input`, so a pane blocked on a permission prompt
 * reads "needs you" without depending on the screen detector reading the row.
 *
 * Not a SIGNAL_SPECS member on purpose: `detectProfile` reads "every signal
 * spec present, gate absent" as the signals-only profile. An install made
 * before this hook existed must keep reading as signals-only, not as a broken
 * 'full' install whose repair would add the wide gate back. Both profiles
 * install it; it is only ever written by a user-run install.
 */
const PERMISSION_REQUEST_SPEC = {
  event: 'PermissionRequest' as const,
  matcher: '',
};

/**
 * Claude Code's `permission_prompt` notification: a permission prompt that has
 * waited, unanswered, for about six seconds. PermissionRequest only says a
 * dialog is ABOUT to show (another hook, the SDK host or a non-interactive
 * session can settle it unseen), so this is what the daemon raises "needs you"
 * on. Matcher-scoped: no other notification type spawns the bridge.
 *
 * Outside SIGNAL_SPECS for the same `detectProfile` reason as
 * PERMISSION_REQUEST_SPEC: an install made before it must keep its profile.
 */
const PERMISSION_NOTIFICATION_SPEC = {
  event: 'Notification' as const,
  matcher: 'permission_prompt',
};

/**
 * Claude Code's `Interrupt` (2.1.335+): a turn ended by an interrupt (Esc,
 * Ctrl+C, a client's stop, a denied permission, a rewind), which fires no
 * Stop. The bridge sends it as an interrupted Stop, so the pane settles at
 * once with no "work finished" alarm, and its `source` says who stopped it.
 *
 * Written only when the Claude Code on PATH knows the event: an older one
 * skips an unknown hook event but warns about it at every start (measured on
 * 2.1.334). Below that version the claude-mod and the keystroke edge cover an
 * interrupt as before. Outside SIGNAL_SPECS for the PERMISSION_REQUEST_SPEC
 * reason: `detectProfile` and the status rows read an install the same with
 * or without it.
 */
const INTERRUPT_SPEC: HookSpec = { event: 'Interrupt', matcher: '' };

/** The first Claude Code version with the `Interrupt` hook event. */
export const INTERRUPT_HOOK_SINCE = '2.1.335';

/** The first Claude Code version that runs an exec-form hook (`command` +
 *  `args`, spawned without a shell). */
export const EXEC_FORM_HOOK_SINCE = '2.1.139';

/** The `x.y.z` in a `claude --version` answer ("2.1.138 (Claude Code)"), or null. */
function claudeVersionNumber(versionLine: string): string | null {
  return /\d+\.\d+\.\d+/.exec(versionLine)?.[0] ?? null;
}

/** Whether a `claude --version` answer is `since` or later; null when the
 *  answer holds no version. */
function claudeVersionAtLeast(versionLine: string | null | undefined, since: string): boolean | null {
  const parse = (v: string): number[] | undefined => /(\d+)\.(\d+)\.(\d+)/.exec(v)?.slice(1, 4).map(Number);
  const got = versionLine ? parse(versionLine) : undefined;
  const min = parse(since);
  if (!got || !min) return null;
  for (let i = 0; i < 3; i++) if (got[i] !== min[i]) return got[i] > min[i];
  return true;
}

/** Whether a `claude --version` answer is a Claude Code with the Interrupt
 *  hook event; null when the answer holds no version. */
export function claudeHasInterruptHook(versionLine: string | null | undefined): boolean | null {
  return claudeVersionAtLeast(versionLine, INTERRUPT_HOOK_SINCE);
}

/** `claude --version` of every Claude Code a shell could launch (null where
 *  one does not answer): the entry must suit whichever one runs. */
async function installedClaudeVersions(): Promise<Array<string | null>> {
  const exes = await claudeInstalls();
  return Promise.all(exes.map(async (exe) => {
    const probe = await probeClaudeExecutable(exe);
    return probe.ok ? probe.version : null;
  }));
}

/** One wmux-owned hook entry in settings.json. */
export interface HookSpec {
  event: HookEvent;
  matcher: string;
  extraArgs?: string;
}

/**
 * The turn-boundary signals plus the AskUserQuestion approval pair — every
 * wmux hook that does NOT fire per tool call. Stop/SubagentStop/SessionStart
 * are turn boundaries by definition, and the approval pair is scoped to a
 * single tool name.
 */
const SIGNAL_SPECS: readonly HookSpec[] = [
  ...HOOK_EVENTS.map((event) => ({ event, matcher: '' })),
  ...ASK_QUESTION_HOOKS,
];

/**
 * #970 — which hooks an install writes.
 *
 *   'full'         signals + the wide PreToolUse permission gate (default)
 *   'signals-only' signals alone; nothing wmux owns runs per tool call
 *
 * The gate hook is spawned on EVERY PreToolUse, and a node process spawn is
 * ~85 ms of the ~120 ms that costs before the bridge has read a byte of stdin
 * — so once the hook exists the cost cannot be optimised away, only not paid.
 * That matters because both things the wide hook does are useless without a
 * web surface: it resolves permission gates (armed only under
 * `wmux web --allow-input`, see WebTerminalServer.canResolveGates) and it
 * feeds `agent.tool_started` liveness (fanned out by emitAgentLiveness, a
 * no-op with no web server). A terminal-only operator pays the spawn for
 * neither. #435 already made this trade once, removing a wide PostToolUse for
 * the same per-tool-call reason; `gatedTools: []` cannot make it, because a
 * policy of "gate nothing" still spawns the process that asks.
 *
 * This is deliberately NOT a persisted setting: settings.json IS the state, so
 * the two can never drift. See `detectProfile`.
 */
export type HookProfile = 'full' | 'signals-only';

/** Every wmux-owned hook in settings.json as (event, matcher) specs — the
 *  single source `installHooks` writes and `statusHooks` checks against. */
export const HOOK_SPECS: readonly HookSpec[] = [...SIGNAL_SPECS, PERMISSION_REQUEST_SPEC, PERMISSION_NOTIFICATION_SPEC, PERMISSION_GATE_SPEC];

/**
 * #2231 — the wmux hook groups for a claude launch configured by its own
 * `--settings` file (a bot worker of an isolated instance): the signals-only
 * profile, run by `bridgePath` — that build's own bridge, not the shared copy
 * under ~/.wmux/hooks the global settings name. Pure.
 */
export function bridgeHookGroups(bridgePath: string): Record<string, Array<{ matcher: string; hooks: Array<{ type: 'command'; command: string }> }>> {
  const out: Record<string, Array<{ matcher: string; hooks: Array<{ type: 'command'; command: string }> }>> = {};
  for (const spec of specsFor('signals-only')) {
    (out[spec.event] ??= []).push({ matcher: spec.matcher, hooks: [{ type: 'command', command: bridgeCommand(bridgePath, spec.event, spec.extraArgs) }] });
  }
  return out;
}

/** The specs a given profile installs. */
export function specsFor(profile: HookProfile): readonly HookSpec[] {
  return profile === 'signals-only' ? [...SIGNAL_SPECS, PERMISSION_REQUEST_SPEC, PERMISSION_NOTIFICATION_SPEC] : HOOK_SPECS;
}

/** Stable identity of a spec — event plus argv tail, since the approval pair
 *  and the gate share the PreToolUse event and only the tail tells them apart. */
function specKey(spec: { event: HookEvent; extraArgs?: string }): string {
  return `${spec.event}${spec.extraArgs ? ` ${spec.extraArgs}` : ''}`;
}

/** Substring that identifies a wmux-owned hook command in settings.json. */
const WMUX_BRIDGE_MARKER = 'wmux-bridge.mjs';

/** Substring that identifies the wmux Claude Code marketplace plugin. */
const WMUX_PLUGIN_MARKER = 'wmux-claude-integration';

/**
 * Filesystem paths the command operates on. Injectable so unit tests can point
 * at a temp dir and never touch the real HOME. `mcp.ts` hardcodes os.homedir();
 * we take the injectable route here because settings.json carries far more user
 * config than `.claude.json` and tests must be guaranteed not to clobber it.
 */
export interface SetupHooksPaths {
  /** Claude Code user settings: `~/.claude/settings.json`. */
  settingsPath: string;
  /** Stable bridge install location: `~/.wmux/hooks/wmux-bridge.mjs`. */
  bridgeDest: string;
  /** Bundled bridge source, or null when it could not be located. */
  bridgeSource: string | null;
  /** The wmux-native this build ships beside a packaged bridge, or one named
   *  by `--native-from`; absent or null when there is none. */
  nativeSource?: string | null;
}

/** `~/.claude/settings.json`: Claude's settings when CLAUDE_CONFIG_DIR is unset. */
function defaultSettingsPath(): string {
  return path.join(os.homedir(), '.claude', 'settings.json');
}

/** A settings.json that holds wmux's hook entries (or references the bridge). */
function holdsWmuxHooks(settingsPath: string): boolean {
  const load = loadSettings(settingsPath);
  if (!load.exists || load.corrupted) return false;
  return installedSpecsIn(load.settings).size > 0 || settingsReferenceBridge(load.settings);
}

/** One Claude config folder a command acts on, with the paths it uses there. */
export interface HookTarget extends ClaudeConfigTarget {
  paths: SetupHooksPaths;
}

export interface HookTargetOptions {
  /**
   * install: the primary folder and every account, plus `~/.claude` when the
   * env points elsewhere and it already holds wmux's entries (kept current).
   * remove / status: `~/.claude` whenever it exists, so nothing is orphaned.
   */
  action: 'install' | 'remove' | 'status';
  /** CLAUDE_CONFIG_DIR to use. Left out, process.env's is read; passed as
   *  undefined, there is none (the app passes its probe's answer). */
  env?: string | undefined;
  /** This instance's `~/.wmux<suffix>`, where accounts.json lives. */
  wmuxDir?: string;
  /** The Claude accounts when the caller holds them (main's account store). */
  accounts?: ReadonlyArray<{ label: string; configDir: string }>;
  base?: SetupHooksPaths;
}

/**
 * Every Claude config folder a command acts on, primary first (see
 * claudeConfigTargets): the env folder or `~/.claude`, then each account.
 * `envRefused` explains a CLAUDE_CONFIG_DIR that was left out.
 */
export function hookTargets(opts: HookTargetOptions): { targets: HookTarget[]; envRefused: string | null } {
  const base = opts.base ?? defaultPaths();
  const { dir, refused } = envClaudeConfigDir('env' in opts ? opts.env : process.env.CLAUDE_CONFIG_DIR);
  const targets = claudeConfigTargets({
    envDir: dir,
    // ~/.claude as the base names it: a caller's (or a test's) own paths.
    defaultSettingsPath: base.settingsPath,
    wmuxDir: opts.wmuxDir ?? path.join(os.homedir(), `.wmux${dataSuffix()}`),
    accounts: opts.accounts,
    includeDefault: opts.action === 'install' ? holdsWmuxHooks : (settingsPath) => fs.existsSync(settingsPath),
  });
  return { targets: targets.map((t) => ({ ...t, paths: { ...base, settingsPath: t.settingsPath } })), envRefused: refused };
}

export function defaultPaths(): SetupHooksPaths {
  const home = os.homedir();
  const bridgeSource = findBridgeSource();
  return {
    settingsPath: defaultSettingsPath(),
    bridgeDest: path.join(home, '.wmux', 'hooks', 'wmux-bridge.mjs'),
    bridgeSource,
    nativeSource: packagedClaudeNativeSource(bridgeSource),
  };
}

/**
 * Locate the bundled bridge script. Walks up from the calling module's
 * directory (same approach as mcp.ts findScript) trying, in order:
 *   - `wmux-bridge.mjs`                        (next to the bundled CLI — CLI 실행 시)
 *   - `cli-bundle/wmux-bridge.mjs`             (패키징 앱의 메인 프로세스 — __dirname이
 *                                               app.asar/.vite/build라 walk-up이
 *                                               Resources에 닿았을 때 cli-bundle/로 진입)
 *   - `integrations/claude/bin/wmux-bridge.mjs` (live dev checkout; preferred
 *                                               over a potentially stale dist)
 *   - `dist/cli-bundle/wmux-bridge.mjs`        (repo build fallback)
 * Returns null when none exist, in which case install aborts with guidance.
 * 주의: 이 함수는 CLI뿐 아니라 hooksBridge.handler(메인 프로세스, 인앱 "hook 설치"
 * 버튼)에서도 호출된다 — cli-bundle/ 후보가 없으면 인앱 설치가 항상 실패한다(#489 후속).
 */
export function findBridgeSourceFrom(startDir: string): string | null {
  const candidates = [
    'wmux-bridge.mjs',
    path.join('cli-bundle', 'wmux-bridge.mjs'),
    // Prefer live checkout source over a potentially stale dist build.
    path.join('integrations', 'claude', 'bin', 'wmux-bridge.mjs'),
    path.join('dist', 'cli-bundle', 'wmux-bridge.mjs'),
  ];
  let dir = startDir;
  for (let i = 0; i < 6; i++) {
    for (const rel of candidates) {
      const candidate = path.join(dir, rel);
      if (fs.existsSync(candidate)) return candidate;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function findBridgeSource(): string | null {
  return findBridgeSourceFrom(__dirname);
}

/**
 * Prototype-pollution-safe JSON.parse reviver — strips dangerous keys so a
 * malicious settings.json cannot poison Object.prototype. Same shape as mcp.ts.
 */
export function safeReviver(key: string, value: unknown): unknown {
  if (key === '__proto__' || key === 'constructor' || key === 'prototype') return undefined;
  return value;
}

/**
 * Build the command string for a hook event, referencing the stable bridge path.
 * Node form: `node "<bridge>" <Event>`. Native form, when `binary` names the
 * wmux-claude-hook copy: `"<copy>" "<bridge>" <Event>`; the copy runs the
 * hook itself, and an older wmux still finds its marker and argv tail in it.
 */
function bridgeCommand(bridgeDest: string, event: HookEvent, extraArgs?: string, binary?: string | null): string {
  // Mirror hooks.json shape: `node "<abs path>" <HookName>`. Quote the path so
  // spaces in the home directory don't break the command. #783: --permission-gate
  // appends an argv token that switches the bridge to the gate JSON mode.
  const runner = binary ? `"${binary}"` : 'node';
  return `${runner} "${bridgeDest}" ${event}${extraArgs ? ` ${extraArgs}` : ''}`;
}

/**
 * The leaf for a hook event. On Windows a native leaf is exec form: the copy
 * as `command` and the rest as `args`, the argv the shell form gives it, so
 * no shell (PowerShell, where Git Bash is missing) parses it (#1882).
 */
function bridgeLeaf(bridgeDest: string, spec: { event: HookEvent; extraArgs?: string }, native: ClaudeNativePlan | null): HookLeaf {
  const binary = native?.binary ?? null;
  if (binary && native?.exec) {
    return { type: 'command', command: binary, args: [bridgeDest, spec.event, ...(spec.extraArgs ? spec.extraArgs.split(' ') : [])] };
  }
  return { type: 'command', command: bridgeCommand(bridgeDest, spec.event, spec.extraArgs, binary) };
}

/**
 * A leaf's command line as text, which every reader here judges: `command`,
 * or for an exec-form leaf the shell form it stands for, `"<command>"
 * "<args[0]>" <args[1..]>`. Null when the leaf is not a command of either
 * shape.
 */
function leafText(leaf: unknown): string | null {
  if (!leaf || typeof leaf !== 'object') return null;
  const { command, args } = leaf as HookLeaf;
  if (typeof command !== 'string') return null;
  if (args === undefined) return command;
  if (!Array.isArray(args) || !args.every((a) => typeof a === 'string')) return null;
  return [`"${command}"`, ...args.map((a, i) => (i === 0 ? `"${a}"` : a))].join(' ');
}

/** Which command a wmux leaf runs: the wmux-claude-hook copy, or node. */
type HookCommandForm = 'node' | 'native';
const NATIVE_LEAF = /^"[^"]*[\\/]wmux-claude-hook(?:\.exe)?" /;

function leafForm(leaf: unknown): HookCommandForm {
  return nativeLeafCopy(leaf) ? 'native' : 'node';
}

/** The wmux-claude-hook copy a native leaf runs (its quoted first token), or
 *  null for a node leaf. */
function nativeLeafCopy(leaf: unknown): string | null {
  const command = leafText(leaf);
  if (command === null || !NATIVE_LEAF.test(command.trim())) return null;
  return /^"([^"]*)"/.exec(command.trim())?.[1] ?? null;
}

/** What an install does with the Interrupt entry: true writes it, false
 *  removes ours, undefined (the Claude Code version is unknown) keeps what
 *  settings.json has. */
export interface InterruptOption {
  interrupt?: boolean;
}

/** A wmux leaf under the `Interrupt` event. */
function hasWmuxInterrupt(settings: Record<string, unknown>): boolean {
  const hooks = settings.hooks;
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) return false;
  const groups = (hooks as Record<string, unknown>)[INTERRUPT_SPEC.event];
  return Array.isArray(groups) && groups.some(isWmuxGroup);
}

/** Remove wmux's leaves under one event; a hand-mixed group keeps the rest. */
function dropWmuxLeaves(hooks: Record<string, unknown>, event: string): void {
  const groups = hooks[event];
  if (!Array.isArray(groups)) return;
  const kept = groups.flatMap((group) => {
    if (!isWmuxGroup(group)) return [group];
    const rest = ((group as HookGroup).hooks as unknown[]).filter((leaf) => !isWmuxLeaf(leaf));
    if (rest.length === 0) return [];
    (group as HookGroup).hooks = rest as HookLeaf[];
    return [group];
  });
  if (kept.length > 0) hooks[event] = kept;
  else delete hooks[event];
}

/** A single hook command leaf, e.g. { type: 'command', command: '…' }, or
 *  exec form, with `args` (Claude Code 2.1.139+). */
interface HookLeaf {
  type: string;
  command: string;
  args?: string[];
}
/** A matcher group, e.g. { matcher: '', hooks: [HookLeaf, …] }. */
interface HookGroup {
  matcher?: string;
  hooks?: HookLeaf[];
  [k: string]: unknown;
}

/** True when a single hook leaf is a wmux-owned command. */
function isWmuxLeaf(leaf: unknown): boolean {
  return leafText(leaf)?.includes(WMUX_BRIDGE_MARKER) ?? false;
}

/**
 * True when a hook group contains a wmux-owned command leaf.
 *
 * Ownership is per GROUP here because that is what DETECTION needs: a group
 * carrying our leaf provides the spec no matter what else the user put beside
 * it. REMOVAL asks a different question and answers it per leaf — see
 * `stripWmuxHooks`.
 */
function isWmuxGroup(group: unknown): boolean {
  if (!group || typeof group !== 'object') return false;
  const hooks = (group as HookGroup).hooks;
  if (!Array.isArray(hooks)) return false;
  return hooks.some(isWmuxLeaf);
}

/**
 * True when a wmux-owned group has the effective scope required by a spec.
 * Claude Code treats an omitted matcher, `""`, and `"*"` as match-all.
 * `Stop` does not support matchers at all, so any string value is ignored.
 * Tool hooks stay stricter: the approval-card pair must name
 * `AskUserQuestion` exactly, rather than merely including it in a broader
 * scope that would reintroduce per-tool hook execution.
 */
function isEffectiveWmuxGroupForSpec(
  group: unknown,
  spec: { event: HookEvent; matcher: string; extraArgs?: string },
): boolean {
  if (!isWmuxGroup(group)) return false;
  const matcher = (group as HookGroup).matcher;
  if (matcher !== undefined && typeof matcher !== 'string') return false;

  // Two specs now share the PreToolUse event — the AskUserQuestion approval
  // pair and the wide `--permission-gate` group (#783) — so the event and the
  // matcher no longer identify a spec on their own. Compare the argv tail as
  // well: a group without `--permission-gate` can never satisfy the gate spec,
  // and the gate's own group can never stand in for the approval card.
  if (!hasArgvTail(group, spec)) return false;

  if (spec.matcher !== '') return matcher === spec.matcher;
  if (spec.event === 'Stop') return true;
  return matcher === undefined || matcher === '' || matcher === '*';
}

/** True when some wmux leaf in the group carries this spec's exact argv tail. */
function hasArgvTail(
  group: unknown,
  spec: { event: HookEvent; extraArgs?: string },
): boolean {
  const hooks = (group as HookGroup).hooks;
  if (!Array.isArray(hooks)) return false;
  return hooks.some((h) => isWmuxLeafWithTail(h, spec));
}

/** True when a single leaf is a wmux command ending in this spec's argv tail. */
function isWmuxLeafWithTail(leaf: unknown, spec: { event: HookEvent; extraArgs?: string }): boolean {
  const command = leafText(leaf);
  if (command === null || !command.includes(WMUX_BRIDGE_MARKER)) return false;
  return command.trim().endsWith(`${spec.event}${spec.extraArgs ? ` ${spec.extraArgs}` : ''}`);
}

/**
 * The wmux specs currently registered in a settings object, keyed by specKey.
 * Shared by `installHooks` (to keep an existing profile) and `statusHooks`
 * (to report one), so the two can never disagree about what is installed.
 */
function installedSpecsIn(settings: Record<string, unknown>): Set<string> {
  const found = new Set<string>();
  const hooks = settings.hooks;
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) return found;
  const hooksMap = hooks as Record<string, unknown>;
  for (const spec of HOOK_SPECS) {
    const groups = hooksMap[spec.event];
    if (Array.isArray(groups) && groups.some((g) => isEffectiveWmuxGroupForSpec(g, spec))) {
      found.add(specKey(spec));
    }
  }
  return found;
}

/**
 * #2404 — how one hook the current build expects stands in settings.json:
 *   'ok'        a wmux group gives it the spec's scope
 *   'outdated'  a wmux leaf for it exists, but under a scope an older build
 *               wrote (the matcher:'' PostToolUse removed on 2026-07-13)
 *   'missing'   no wmux leaf for it at all (Notification on a pre-#2390 install)
 */
export type HookSpecState = 'ok' | 'missing' | 'outdated';

export interface HookSpecStatus extends HookSpec {
  /** Display name, e.g. `Notification:permission_prompt`. Built here so the
   *  CLI and the Settings card print the same words. */
  label: string;
  state: HookSpecState;
}

function specLabel(spec: HookSpec): string {
  return `${spec.event}${spec.matcher ? `:${spec.matcher}` : ''}${spec.extraArgs ? ` ${spec.extraArgs}` : ''}`;
}

/** A wmux group that gives `spec` its scope, with its leaf in `form`. */
function isCurrentWmuxGroupForSpec(group: unknown, spec: HookSpec, form: HookCommandForm): boolean {
  if (!isEffectiveWmuxGroupForSpec(group, spec)) return false;
  const hooks = (group as HookGroup).hooks as unknown[];
  return hooks.some((leaf) => isWmuxLeafWithTail(leaf, spec) && leafForm(leaf) === form);
}

function specState(groups: unknown, spec: HookSpec, form: HookCommandForm): HookSpecState {
  if (!Array.isArray(groups)) return 'missing';
  if (groups.some((g) => isCurrentWmuxGroupForSpec(g, spec, form))) return 'ok';
  return groups.some((g) => isWmuxGroup(g) && hasArgvTail(g, spec)) ? 'outdated' : 'missing';
}

/**
 * #2404 — the installed hook set compared with the one this build expects.
 * The expected set is `specsFor(profile)`, the list `installHooks` writes, and
 * the profile is the derived one, so an install from before a hook existed is
 * measured against its own profile and never grows the gate. A hook in the
 * other command form than `form` (node where the copy is available, or the
 * copy where it is not) is outdated.
 */
export function hookSetStatus(settings: Record<string, unknown>, form: HookCommandForm = 'node'): { profile: HookProfile; hooks: HookSpecStatus[] } {
  const profile = detectProfile(settings);
  const map = settings.hooks && typeof settings.hooks === 'object' && !Array.isArray(settings.hooks)
    ? (settings.hooks as Record<string, unknown>)
    : {};
  return {
    profile,
    hooks: specsFor(profile).map((spec) => ({ ...spec, label: specLabel(spec), state: specState(map[spec.event], spec, form) })),
  };
}

/**
 * #970 — the profile a settings.json is already on. DERIVED, never stored: the
 * installed hooks ARE the profile, so no marker file can go stale against them,
 * and a bare re-run can never resurrect a gate hook the operator removed by
 * hand — which is the whole point for anyone who wants "wmux cannot participate
 * in permission decisions" to hold by construction.
 *
 * 'signals-only' requires EVERY signal spec present AND the gate absent. A
 * partial install (some signals missing) is a broken 'full' install to repair,
 * not a profile to preserve, so it reads as 'full' and a bare `wmux setup-hooks`
 * heals it. No wmux hooks at all also reads as 'full' — the fresh-install default.
 */
export function detectProfile(settings: Record<string, unknown>): HookProfile {
  const installed = installedSpecsIn(settings);
  // SessionEnd joined the signals later: a signals-only install made before it
  // lacks it and must still read as signals-only, or the update would bring
  // the gate back. The update then adds SessionEnd like any missing signal.
  const allSignals = SIGNAL_SPECS.every((spec) => spec.event === 'SessionEnd' || installed.has(specKey(spec)));
  const gate = installed.has(specKey(PERMISSION_GATE_SPEC));
  return allSignals && !gate ? 'signals-only' : 'full';
}

// ----- Settings load (corruption-aware) -----------------------------------

interface LoadResult {
  /** Parsed settings object (empty when the file is absent). */
  settings: Record<string, unknown>;
  exists: boolean;
  /** Set when the file exists but is unparseable — caller MUST abort. */
  corrupted: boolean;
}

/**
 * Read settings.json. A missing file is fine (returns an empty object to seed a
 * fresh install). A file that exists but does not parse is reported as corrupted
 * so the caller can ABORT — unlike mcp.ts's `.claude.json` recovery choice, we
 * never overwrite a corrupted settings.json because it carries far more user
 * config (model, permissions, env, statusline, …) and silently clobbering it
 * would be destructive.
 */
function loadSettings(settingsPath: string): LoadResult {
  if (!fs.existsSync(settingsPath)) {
    return { settings: {}, exists: false, corrupted: false };
  }
  let raw: string;
  try {
    raw = fs.readFileSync(settingsPath, 'utf8');
  } catch {
    return { settings: {}, exists: true, corrupted: true };
  }
  const bare = stripBom(raw);
  // An empty file is treated as an empty object, not corruption.
  if (bare.trim().length === 0) {
    return { settings: {}, exists: true, corrupted: false };
  }
  try {
    const parsed = JSON.parse(bare, safeReviver) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { settings: {}, exists: true, corrupted: true };
    }
    return { settings: parsed as Record<string, unknown>, exists: true, corrupted: false };
  } catch {
    return { settings: {}, exists: true, corrupted: true };
  }
}

/**
 * Strip every wmux-owned hook LEAF from a settings.hooks map, dropping any
 * group, event array (and the `hooks` key itself) left empty. Returns the
 * number of leaves removed. Mutates `settings` in place. Used by both install
 * (clear-then-add) and remove.
 *
 * PRESERVES every foreign (non-wmux) hook, including one the user put INSIDE a
 * group of ours. Claude Code's schema lets a single matcher group hold several
 * command leaves, so "is this group wmux's?" and "is this command wmux's?" are
 * different questions: filtering whole groups answers the first and takes the
 * user's own leaf as collateral — on `--remove`, and on every reinstall, since
 * install is clear-then-add through this same function. Every group wmux
 * writes holds exactly one leaf and nothing else, so for wmux's own output the
 * two granularities are byte-identical; they diverge only in the hand-mixed
 * case, which is the one worth getting right. (#781: the report of
 * "setup-hooks wiped my PreToolUse" was a group whose command pointed at
 * wmux-bridge.mjs itself, which is correctly wmux-owned and thus refreshed,
 * not a foreign hook destroyed.)
 */
function stripWmuxHooks(settings: Record<string, unknown>): number {
  const hooks = settings.hooks;
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) return 0;
  const hooksMap = hooks as Record<string, unknown>;
  let removed = 0;
  for (const event of Object.keys(hooksMap)) {
    const groups = hooksMap[event];
    if (!Array.isArray(groups)) continue;
    const kept: unknown[] = [];
    for (const group of groups) {
      if (!isWmuxGroup(group)) {
        kept.push(group);
        continue;
      }
      const leaves = (group as HookGroup).hooks as unknown[];
      const foreign = leaves.filter((leaf) => !isWmuxLeaf(leaf));
      removed += leaves.length - foreign.length;
      // Ours alone: the group goes with the leaf, exactly as before.
      if (foreign.length === 0) continue;
      // Hand-mixed: keep the group, the matcher, and the user's leaves.
      (group as HookGroup).hooks = foreign as HookLeaf[];
      kept.push(group);
    }
    if (kept.length === 0) {
      delete hooksMap[event];
    } else {
      hooksMap[event] = kept;
    }
  }
  if (Object.keys(hooksMap).length === 0) {
    delete settings.hooks;
  }
  return removed;
}

// ----- Plugin manifest detection ------------------------------------------

/** Recursively test whether any object key OR string value contains `needle`. */
function jsonMentions(value: unknown, needle: string, depth = 0): boolean {
  if (depth > 20) return false;
  if (typeof value === 'string') return value.includes(needle);
  if (Array.isArray(value)) {
    return value.some((v) => jsonMentions(v, needle, depth + 1));
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k.includes(needle)) return true;
      if (jsonMentions(v, needle, depth + 1)) return true;
    }
  }
  return false;
}

/**
 * Authoritative install-time detection of the `wmux-claude-integration`
 * marketplace plugin via Claude Code's installed-plugins manifest
 * (`<claudeDir>/plugins/installed_plugins.json`). Returns true when the manifest
 * references the plugin by key or value. A missing OR malformed manifest is
 * tolerated and treated as "not installed" — fail-open to the plugin-LESS
 * install path so a corrupt manifest never blocks `wmux setup-hooks`.
 */
function detectPluginViaManifest(settingsPath: string): boolean {
  const manifestPath = path.join(path.dirname(settingsPath), 'plugins', 'installed_plugins.json');
  let raw: string;
  try {
    raw = fs.readFileSync(manifestPath, 'utf8');
  } catch {
    return false; // absent / unreadable
  }
  try {
    const parsed = JSON.parse(raw, safeReviver) as unknown;
    return jsonMentions(parsed, WMUX_PLUGIN_MARKER);
  } catch {
    return false; // malformed
  }
}

/**
 * A plugin can be INSTALLED (listed in installed_plugins.json) yet DISABLED
 * through Claude Code's `enabledPlugins` settings map — in which case its
 * hooks.json is NOT loaded. Treating such a plugin as active would strip the
 * working settings.json hook entries and leave the user with no wmux hooks at
 * all (codex review). Only an EXPLICIT `false` counts as disabled: an entry
 * absent from `enabledPlugins` means Claude Code runs the installed plugin.
 */
function isPluginExplicitlyDisabled(settings: Record<string, unknown>): boolean {
  const enabled = settings['enabledPlugins'];
  if (!enabled || typeof enabled !== 'object' || Array.isArray(enabled)) return false;
  for (const [key, value] of Object.entries(enabled as Record<string, unknown>)) {
    if (key.includes(WMUX_PLUGIN_MARKER) && value === false) return true;
  }
  return false;
}

// ----- Bridge copy --------------------------------------------------------

interface BridgeCopyResult {
  copied: boolean;
  /** Set when the source could not be located. */
  warning: string | null;
}

/** Copy the bundled bridge to the stable dest, overwriting any existing copy. */
function copyBridge(paths: SetupHooksPaths): BridgeCopyResult {
  if (!paths.bridgeSource) {
    return {
      copied: false,
      warning:
        'Could not locate the bundled wmux-bridge.mjs next to this CLI. Reinstall wmux or run from a repo checkout.',
    };
  }
  const dir = path.dirname(paths.bridgeDest);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(paths.bridgeSource, paths.bridgeDest);
  return { copied: true, warning: null };
}

// ----- Install ------------------------------------------------------------

export interface InstallOutcome {
  ok: boolean;
  settingsPath: string;
  bridgeDest: string;
  bridgeSource: string | null;
  /** Events written into settings.json. */
  events: HookEvent[];
  /**
   * #970 — the hook profile this run installed. Absent an explicit
   * `--signals-only`/`--with-gate`, it is whatever settings.json was already
   * on, so a refresh never silently changes it.
   */
  profile: HookProfile;
  bridgeCopied: boolean;
  /**
   * True when the wmux-claude-integration marketplace plugin was detected. In
   * that case we do NOT write hook entries (the plugin owns them) and instead
   * strip any duplicate settings.json entries to prevent double signals.
   */
  pluginDetected: boolean;
  /** Duplicate wmux hook groups removed because the plugin already owns them. */
  removedForPlugin: number;
  /** Non-fatal warning (e.g. partial copy), or null. */
  warning: string | null;
  /** Fatal error (corruption / missing bridge); when set, ok is false. */
  error: string | null;
  /** The wmux-claude-hook copy the entries run, or null for node; absent
   *  when no native plan was made. */
  native?: string | null;
  /** Why the entries run node, when they do. */
  nativeReason?: string | null;
}

/** What makes the native plan: `--native-from`, `--reprobe`, and whether
 *  this is an isolated instance (node form only). */
export interface ClaudeNativeOptions {
  nativeFrom?: string;
  reprobe?: boolean;
  suffixed?: boolean;
  platform?: NodeJS.Platform;
  /** `claude --version` of each Claude Code the entries are for (tests inject
   *  them); null where unknown. Default: every install a shell could run. */
  claudeVersions?: () => Promise<Array<string | null>>;
}

/** `claude --version` of each Claude Code the entries are for; null when
 *  they could not be listed. Asked once per install or update. */
async function claudeVersionsFor(opts: ClaudeNativeOptions): Promise<Array<string | null> | null> {
  try {
    return await (opts.claudeVersions ?? installedClaudeVersions)();
  } catch {
    return null;
  }
}

/** Whether the entries get Claude Code's `Interrupt` hook (see INTERRUPT_SPEC). */
function interruptOption(versions: Array<string | null> | null): InterruptOption {
  if (versions === null) return {};
  const has = versions.map(claudeHasInterruptHook);
  // One install without the event would warn at every start: no entry. Any
  // version unknown (or no install found): leave the entry as it is.
  if (has.includes(false)) return { interrupt: false };
  if (has.length === 0 || has.includes(null)) return {};
  return { interrupt: true };
}

/** Install or refresh the copy, then say which form the entries take. */
export function planClaudeNative(paths: SetupHooksPaths, opts: ClaudeNativeOptions = {}): Promise<ClaudeNativePlan> {
  return prepareClaudeNative({
    nativeSource: opts.nativeFrom ?? paths.nativeSource ?? null,
    bridgeSource: paths.bridgeSource,
    bridgeDest: paths.bridgeDest,
    suffixed: opts.suffixed ?? dataSuffix() !== '',
    reprobe: opts.reprobe,
    platform: opts.platform,
  });
}

/** Why `--native-from <path>` cannot be used (no file there), or null. */
export function nativeFromRefusal(file: string): string | null {
  try {
    if (fs.statSync(file).isFile()) return null;
  } catch { /* reported below */ }
  return `--native-from: no file at ${path.resolve(file)}`;
}

/**
 * `--runtime node|native`: record which form installs write. The file is
 * shared with the installed wmux, so only an installed app's CLI, not
 * suffixed, writes it; any other returns the warning to print and writes
 * nothing.
 */
export function applyRuntimeFlag(paths: SetupHooksPaths, runtime: ClaudeHookRuntime, suffixed: boolean): string | null {
  if (suffixed || !isPackagedBridge(paths.bridgeSource)) {
    const who = suffixed ? 'an isolated instance' : 'a CLI that is not an installed wmux\'s';
    return `warning: --runtime ${runtime} ignored: ${who} does not change the runtime your installed wmux uses`;
  }
  writeClaudeRuntime(path.dirname(paths.bridgeDest), runtime);
  return null;
}

/** `installHooks` with the native form decided first: the copy is prepared
 *  (and probed) before settings.json is read, never inside its
 *  read-modify-write. */
export async function installHooksWithNative(
  paths: SetupHooksPaths,
  requestedProfile?: HookProfile,
  opts: ClaudeNativeOptions = {},
): Promise<InstallOutcome> {
  const writes = writesEntries(paths);
  const versions = writes ? await claudeVersionsFor(opts) : null;
  const plan = writes ? await preparedNativePlan(paths, opts, versions) : null;
  return installHooks(paths, requestedProfile, plan, interruptOption(versions));
}

/** willWriteEntries, where a settings file that cannot be read counts as one that will not. */
function writesEntries(paths: SetupHooksPaths): boolean {
  try { return willWriteEntries(paths); } catch { return false; }
}

/**
 * Why the Windows entries stay on node for these Claude Codes, or null. They
 * are exec form there, which a Claude Code before EXEC_FORM_HOOK_SINCE runs
 * as a shell line without its args, so every hook would fail: one such
 * install keeps them on node. A version that could not be read does not:
 * wmux starts only a claude it finds, and Claude Code updates itself.
 */
function execFormRefusal(versions: Array<string | null> | null): string | null {
  const old = (versions ?? []).find((v) => claudeVersionAtLeast(v, EXEC_FORM_HOOK_SINCE) === false);
  // The version alone: the raw `--version` line already ends in "(Claude Code)".
  const version = old ? claudeVersionNumber(old) : null;
  return version ? `Claude Code ${version} cannot start the native entries without a shell (needs ${EXEC_FORM_HOOK_SINCE} or later)` : null;
}

/**
 * planClaudeNative for an install or update about to write entries. A
 * preparation that throws (an unwritable ~/.wmux/hooks) is a plan with no
 * copy and that reason: the entries are written on node, as when the copy
 * does not pass, and the reason is reported.
 */
async function preparedNativePlan(paths: SetupHooksPaths, opts: ClaudeNativeOptions, versions: Array<string | null> | null): Promise<ClaudeNativePlan> {
  const windows = (opts.platform ?? process.platform) === 'win32';
  const refusal = windows ? execFormRefusal(versions) : null;
  // Kept for status (statusHooks), which expects node while it stands. Not
  // from an isolated instance: ~/.wmux/hooks is the installed wmux's.
  if (windows && !(opts.suffixed ?? dataSuffix() !== '')) recordExecRefusal(path.dirname(paths.bridgeDest), refusal);
  if (refusal) return { binary: null, reason: refusal };
  try {
    return await planClaudeNative(paths, opts);
  } catch (err) {
    return { binary: null, reason: `the hook copy could not be prepared: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/**
 * Every Claude folder an install writes, through the native path. They share
 * the base paths (bridge, copy, shipped build); only settings.json differs. So
 * the copy is prepared (and probed) once, before any settings.json is read,
 * when any folder will write entries, and each folder's entries name that one
 * copy. A folder whose write throws fails only itself.
 */
export async function installHookTargetsWithNative(
  targets: ReadonlyArray<HookTarget>,
  requestedProfile?: HookProfile,
  opts: ClaudeNativeOptions = {},
): Promise<Array<{ target: HookTarget; outcome: InstallOutcome }>> {
  const writing = targets.map((t) => writesEntries(t.paths));
  const versions = writing.some(Boolean) ? await claudeVersionsFor(opts) : null;
  const plan = writing.some(Boolean) ? await preparedNativePlan(targets[0].paths, opts, versions) : null;
  const interrupt = interruptOption(versions);
  // A folder that writes no entries (plugin-owned, corrupt) reports no copy.
  return targets.map((t, i) => contained(t, (p) => installHooks(p, requestedProfile, writing[i] ? plan : null, interrupt), (error) => failedInstall(t.paths, error, requestedProfile)));
}

/** `updateHooks` with the native form decided first, as installHooksWithNative. */
export async function updateHooksWithNative(paths: SetupHooksPaths, opts: ClaudeNativeOptions = {}): Promise<UpdateOutcome> {
  const writes = writesEntries(paths);
  const versions = writes ? await claudeVersionsFor(opts) : null;
  const plan = writes ? await preparedNativePlan(paths, opts, versions) : null;
  return updateHooks(paths, plan, interruptOption(versions));
}

/** True when the marketplace plugin is installed and not disabled: it
 *  registers the hooks then, and install and update write no entries. */
function pluginOwnsHooks(settingsPath: string, settings: Record<string, unknown>): boolean {
  return detectPluginViaManifest(settingsPath) && !isPluginExplicitlyDisabled(settings);
}

/** False when an install would write no entries (settings.json corrupt, or
 *  the plugin owns the hooks): then no copy is made or run. Read again by
 *  the install itself, which decides. */
function willWriteEntries(paths: SetupHooksPaths): boolean {
  const load = loadSettings(paths.settingsPath);
  return !load.corrupted && !pluginOwnsHooks(paths.settingsPath, load.settings);
}

/**
 * @param requestedProfile explicit `--signals-only` / `--with-gate`. Omitted
 *   (a bare `wmux setup-hooks`) means KEEP whatever profile settings.json is
 *   already on — a refresh that quietly re-added the gate would undo the
 *   operator's choice on the next app update, which is exactly the stale-script
 *   failure `refreshHookBridge` exists to avoid.
 */
export function installHooks(
  paths: SetupHooksPaths,
  requestedProfile?: HookProfile,
  native: ClaudeNativePlan | null = null,
  opts: InterruptOption = {},
): InstallOutcome {
  const binary = native?.binary ?? null;
  const base: InstallOutcome = {
    ok: false,
    settingsPath: paths.settingsPath,
    bridgeDest: paths.bridgeDest,
    bridgeSource: paths.bridgeSource,
    events: [],
    profile: requestedProfile ?? 'full',
    bridgeCopied: false,
    pluginDetected: false,
    removedForPlugin: 0,
    warning: null,
    error: null,
    ...(native ? { native: binary, nativeReason: native.reason } : {}),
  };

  // 1. Load settings; abort on corruption rather than clobbering user config.
  //    Done before touching the bridge so a corrupt config never triggers a
  //    pointless copy, and so plugin detection can gate the whole install.
  const load = loadSettings(paths.settingsPath);
  if (load.corrupted) {
    return {
      ...base,
      error:
        `settings.json at ${paths.settingsPath} is not valid JSON — aborting to avoid ` +
        `overwriting your Claude Code config. Fix or remove the file and re-run.`,
    };
  }

  const settings = load.settings;
  // Resolved BEFORE any mutation — `stripWmuxHooks` below erases the very
  // entries the derivation reads.
  const profile: HookProfile = requestedProfile ?? detectProfile(settings);
  const withInterrupt = opts.interrupt ?? hasWmuxInterrupt(settings);
  const specs = withInterrupt ? [...specsFor(profile), INTERRUPT_SPEC] : specsFor(profile);

  // 2. Plugin-aware short-circuit: when the wmux-claude-integration marketplace
  //    plugin is installed AND enabled it already registers these hooks.
  //    Writing them here too would double every Stop/SubagentStop/SessionStart
  //    signal, so we skip the install and instead strip any duplicate
  //    settings.json entries left over from a previous plugin-LESS run. All
  //    foreign hooks are preserved. An installed-but-DISABLED plugin loads no
  //    hooks, so it must NOT short-circuit — the settings.json entries are the
  //    only live installation in that case (codex review).
  if (pluginOwnsHooks(paths.settingsPath, settings)) {
    const removedForPlugin = stripWmuxHooks(settings);
    if (removedForPlugin > 0) {
      writeJsonAtomic(paths.settingsPath, settings, { keepBom: true });
    }
    return {
      ...base,
      ok: true,
      pluginDetected: true,
      removedForPlugin,
      // The plugin's hooks.json is a fixed profile that includes the gate, and
      // settings.json entries would only double the signals. Say so instead of
      // reporting a signals-only install that did not happen (#970).
      profile: 'full',
      ...(requestedProfile === 'signals-only'
        ? {
            warning:
              '--signals-only had no effect: the wmux-claude-integration plugin owns these ' +
              'hooks and its profile includes the permission gate. Disable or uninstall the ' +
              'plugin and re-run to install the signals-only profile from settings.json.',
          }
        : {}),
    };
  }

  // 3. Locate + copy the bridge; without it the hooks would be inert.
  const copy = copyBridge(paths);
  if (!copy.copied) {
    return { ...base, error: copy.warning };
  }

  // 4. Idempotent merge: drop any stale wmux groups first, then append fresh
  //    ones. This preserves all foreign hooks and every other settings key.
  stripWmuxHooks(settings);

  const hooks =
    settings.hooks && typeof settings.hooks === 'object' && !Array.isArray(settings.hooks)
      ? (settings.hooks as Record<string, unknown>)
      : {};

  for (const spec of specs) {
    const group: HookGroup = {
      matcher: spec.matcher,
      hooks: [bridgeLeaf(paths.bridgeDest, spec, native)],
    };
    const existing = hooks[spec.event];
    hooks[spec.event] = Array.isArray(existing) ? [...existing, group] : [group];
  }
  settings.hooks = hooks;

  // 4. Atomic write.
  writeJsonAtomic(paths.settingsPath, settings, { keepBom: true });

  return {
    ...base,
    ok: true,
    bridgeCopied: true,
    profile,
    events: specs.map((s) => s.event),
  };
}

// ----- Update (Settings button) -------------------------------------------

export interface UpdateOutcome {
  ok: boolean;
  settingsPath: string;
  profile: HookProfile;
  /** The hooks this call wrote: missing ones added, outdated ones rewritten. */
  updated: string[];
  error: string | null;
  /** As InstallOutcome: the copy the entries run, or null for node. */
  native?: string | null;
  nativeReason?: string | null;
}

/**
 * #2404 — bring an existing install up to the hook set this build expects,
 * touching only what differs. Unlike `installHooks` (clear-then-add, which
 * moves every wmux group to the end of its event), this appends the missing
 * specs and rewrites only the wmux leaves of an outdated one; every other
 * group, foreign or wmux, keeps its place. The profile is the derived one, so
 * a signals-only install stays signals-only. Run only from an explicit click
 * (owner decision 2026-07-17): nothing calls this on its own.
 */
export function updateHooks(paths: SetupHooksPaths, native: ClaudeNativePlan | null = null, opts: InterruptOption = {}): UpdateOutcome {
  const binary = native?.binary ?? null;
  const form: HookCommandForm = binary ? 'native' : 'node';
  const base: UpdateOutcome = {
    ok: false, settingsPath: paths.settingsPath, profile: 'full', updated: [], error: null,
    ...(native ? { native: binary, nativeReason: native.reason } : {}),
  };
  const load = loadSettings(paths.settingsPath);
  if (load.corrupted) {
    return {
      ...base,
      error:
        `settings.json at ${paths.settingsPath} is not valid JSON — aborting to avoid ` +
        `overwriting your Claude Code config. Fix or remove the file and retry.`,
    };
  }
  const settings = load.settings;
  // The plugin owns the hooks then; settings.json entries would double them.
  if (pluginOwnsHooks(paths.settingsPath, settings)) {
    return { ...base, ok: true };
  }
  const { profile, hooks: rows } = hookSetStatus(settings, form);
  const stale = rows.filter((r) => r.state !== 'ok');
  // Written for a Claude Code with the event, or already there while the
  // version is unknown: either way kept in the entries' current form.
  if (opts.interrupt === true || (opts.interrupt === undefined && hasWmuxInterrupt(settings))) {
    const current = settings.hooks && typeof settings.hooks === 'object' && !Array.isArray(settings.hooks)
      ? (settings.hooks as Record<string, unknown>)[INTERRUPT_SPEC.event]
      : undefined;
    const state = specState(current, INTERRUPT_SPEC, form);
    if (state !== 'ok') stale.push({ ...INTERRUPT_SPEC, label: specLabel(INTERRUPT_SPEC), state });
  }
  const dropInterrupt = opts.interrupt === false && hasWmuxInterrupt(settings);
  if (stale.length === 0 && !dropInterrupt) return { ...base, ok: true, profile };

  const copy = copyBridge(paths);
  if (!copy.copied) return { ...base, profile, error: copy.warning };

  const hooks =
    settings.hooks && typeof settings.hooks === 'object' && !Array.isArray(settings.hooks)
      ? (settings.hooks as Record<string, unknown>)
      : {};
  for (const spec of stale) {
    const existing = Array.isArray(hooks[spec.event]) ? (hooks[spec.event] as unknown[]) : [];
    const kept: unknown[] = [];
    for (const group of existing) {
      // An outdated spec's own leaves go; a hand-mixed group keeps the
      // user's leaves and its place, as in `stripWmuxHooks`.
      if (spec.state !== 'outdated' || !isWmuxGroup(group) || isCurrentWmuxGroupForSpec(group, spec, form)) {
        kept.push(group);
        continue;
      }
      const leaves = (group as HookGroup).hooks as unknown[];
      const rest = leaves.filter((leaf) => !isWmuxLeafWithTail(leaf, spec));
      if (rest.length === 0) continue;
      (group as HookGroup).hooks = rest as HookLeaf[];
      kept.push(group);
    }
    kept.push({
      matcher: spec.matcher,
      hooks: [bridgeLeaf(paths.bridgeDest, spec, native)],
    });
    hooks[spec.event] = kept;
  }
  if (dropInterrupt) dropWmuxLeaves(hooks, INTERRUPT_SPEC.event);
  settings.hooks = hooks;
  writeJsonAtomic(paths.settingsPath, settings, { keepBom: true });
  return { ...base, ok: true, profile, updated: [...stale.map((r) => r.label), ...(dropInterrupt ? [specLabel(INTERRUPT_SPEC)] : [])] };
}

// ----- Fan-out worker allow-list (Settings button) ------------------------

export interface AllowWorkerToolsOutcome {
  ok: boolean;
  settingsPath: string;
  /** Entries this call added (already-present ones are not repeated). */
  added: string[];
  error: string | null;
}

/**
 * Add the minimal fan-out worker tool list to `permissions.allow` in Claude
 * Code's user settings, so a worker's report-back calls never stop on a prompt.
 *
 * Only ever the fixed list in FANOUT_WORKER_ALLOWED_TOOLS — never `mcp__wmux`
 * as a whole, which would pre-approve every tool wmux exposes. Same load and
 * atomic write as the hook install: a corrupted settings.json aborts rather
 * than being overwritten, and every other key and allow entry is kept.
 */
export function allowFanoutWorkerTools(paths: Pick<SetupHooksPaths, 'settingsPath'>): AllowWorkerToolsOutcome {
  const base: AllowWorkerToolsOutcome = { ok: false, settingsPath: paths.settingsPath, added: [], error: null };
  const load = loadSettings(paths.settingsPath);
  if (load.corrupted) {
    return {
      ...base,
      error:
        `settings.json at ${paths.settingsPath} is not valid JSON — aborting to avoid ` +
        `overwriting your Claude Code config. Fix or remove the file and retry.`,
    };
  }
  const settings = load.settings;
  const perms =
    settings.permissions && typeof settings.permissions === 'object' && !Array.isArray(settings.permissions)
      ? (settings.permissions as Record<string, unknown>)
      : {};
  const allow = Array.isArray(perms.allow) ? [...(perms.allow as unknown[])] : [];
  const added = FANOUT_WORKER_ALLOWED_TOOLS.filter((t) => !allow.includes(t));
  if (added.length === 0) return { ...base, ok: true };
  perms.allow = [...allow, ...added];
  settings.permissions = perms;
  writeJsonAtomic(paths.settingsPath, settings, { keepBom: true });
  return { ...base, ok: true, added };
}

export interface RemoveWorkerToolsOutcome {
  ok: boolean;
  settingsPath: string;
  removed: string[];
  error: string | null;
}

/**
 * Undo `allowFanoutWorkerTools`: drop exactly the entries of that fixed list,
 * all in wmux's own `mcp__wmux__` namespace, and nothing else from
 * `permissions`. Same load and atomic write as the grant.
 */
export function removeFanoutWorkerTools(paths: Pick<SetupHooksPaths, 'settingsPath'>): RemoveWorkerToolsOutcome {
  const base: RemoveWorkerToolsOutcome = { ok: true, settingsPath: paths.settingsPath, removed: [], error: null };
  const load = loadSettings(paths.settingsPath);
  if (load.corrupted) {
    return { ...base, ok: false, error: `settings.json at ${paths.settingsPath} is not valid JSON; it was left untouched.` };
  }
  const perms = load.settings.permissions;
  if (!perms || typeof perms !== 'object' || Array.isArray(perms)) return base;
  const allow = (perms as Record<string, unknown>).allow;
  if (!Array.isArray(allow)) return base;
  const removed = FANOUT_WORKER_ALLOWED_TOOLS.filter((t) => allow.includes(t));
  if (removed.length === 0) return base;
  const kept = allow.filter((t) => !removed.includes(t));
  if (kept.length > 0) (perms as Record<string, unknown>).allow = kept;
  else delete (perms as Record<string, unknown>).allow;
  if (Object.keys(perms).length === 0) delete load.settings.permissions;
  writeJsonAtomic(paths.settingsPath, load.settings, { keepBom: true });
  return { ...base, removed };
}

// ----- Boot-time script refresh -------------------------------------------

/** What a boot-time bridge refresh did — mirrors setupStatusline's RefreshOutcome. */
export type BridgeRefreshOutcome =
  | 'refreshed'     // installed bridge was stale OR missing; the bundled one (re)written
  | 'up-to-date'    // byte-identical, nothing written
  | 'not-installed' // no wmux hooks reference the stable bridge — nothing to refresh
  | 'no-source'     // bundled bridge not locatable (broken install / odd layout)
  | 'failed';       // read/copy error — the old bridge keeps working, just stale

/** True when settings.json has at least one wmux-owned hook group referencing
 *  the stable bridge — i.e. the plugin-LESS install this refresh owns. */
function settingsReferenceBridge(settings: Record<string, unknown>): boolean {
  const hooks = settings.hooks;
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) return false;
  return Object.values(hooks as Record<string, unknown>).some(
    (groups) => Array.isArray(groups) && groups.some((g) => isWmuxGroup(g)),
  );
}

/**
 * Bring `~/.wmux/hooks/wmux-bridge.mjs` up to the bundled version at boot.
 *
 * Same stale-by-construction problem as the statusline script (see
 * setupStatusline.refreshStatuslineScript): the bridge is copied to a stable
 * path so it survives Squirrel's `app-x.y.z` swap, which is exactly why an app
 * update never refreshed it — the user had to re-run `wmux setup-hooks` by hand,
 * and a stale bridge silently keeps its old behavior (a real case: the log
 * rotation + activity-stamp throttle from the "30+ sessions" scaling fix never
 * reached an already-installed bridge, so its bridge.log grew without bound).
 *
 * Scope is deliberately narrow — this owns ONLY the plugin-LESS copy under
 * `~/.wmux/hooks/`, and only when settings.json actually references it. It does
 * NOT touch the marketplace plugin's own bridge under
 * `~/.claude/plugins/cache/…` — that copy is versioned and updated by Claude
 * Code's plugin system, not by wmux. And like the statusline refresh it never
 * writes settings.json, so it cannot enroll a user or resurrect a hook they
 * removed: no wmux hook groups → 'not-installed', nothing happens.
 *
 * The settings reference is checked BEFORE the file is read, so a hook still
 * pointing at a bridge that has since been deleted is REPAIRED rather than
 * written off as uninstalled — otherwise every configured hook would keep
 * targeting a nonexistent file and this reconcile would never fix it.
 *
 * tmp+rename because the bridge is spawned on every Stop/SubagentStop/etc.; a
 * plain copy could hand a half-written script to a hook firing mid-copy. The
 * tmp name carries the pid so two instances racing at boot can't interleave.
 */
export function refreshHookBridge(paths: SetupHooksPaths): BridgeRefreshOutcome {
  if (!paths.bridgeSource) return 'no-source';
  try {
    const load = loadSettings(paths.settingsPath);
    if (load.corrupted || !settingsReferenceBridge(load.settings)) return 'not-installed';
    const source = fs.readFileSync(paths.bridgeSource);
    // A missing destination is a repair case, not "up to date" — read it
    // defensively (ENOENT → force a write) rather than gating on existsSync.
    let current: Buffer | null = null;
    try {
      current = fs.readFileSync(paths.bridgeDest);
    } catch {
      current = null;
    }
    if (current && source.equals(current)) return 'up-to-date';
    const destDir = path.dirname(paths.bridgeDest);
    if (!fs.existsSync(destDir)) fs.mkdirSync(destDir, { recursive: true });
    const tmp = paths.bridgeDest + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, source);
    fs.renameSync(tmp, paths.bridgeDest);
    return 'refreshed';
  } catch {
    return 'failed';
  }
}

/**
 * #2104 — the hook bridge and the statusline script live at suffix-BLIND paths
 * (`~/.wmux/hooks/`) that the global `~/.claude/settings.json` references, so
 * an isolated instance (WMUX_DATA_SUFFIX set) has no copy of its own to keep:
 * its agents already run the production bridge, which reads the suffix from
 * the pane env at runtime. Refreshing from an isolated instance would only
 * overwrite the production install with this build's scripts. So the implicit
 * boot refresh skips, and the explicit `setup-hooks` / `setup-statusline`
 * commands warn and proceed — the same split as #1151's MCP registration.
 * Returns null on the unsuffixed (production) instance.
 */
export function isolatedScriptsNotice(): string | null {
  const suffix = dataSuffix();
  if (suffix === '') return null;
  return `warning: WMUX_DATA_SUFFIX=${suffix} is set — this is an isolated instance, but ` +
    'the hook bridge, statusline script and ~/.claude/settings.json are shared with your ' +
    'production wmux, so this changes the production install';
}

/** Boot-time entry for `refreshHookBridge`: never touches the shared bridge
 *  from an isolated instance (#2104, see isolatedScriptsNotice). */
export function refreshHookBridgeAtBoot(paths: SetupHooksPaths): BridgeRefreshOutcome | 'isolated' {
  if (dataSuffix() !== '') return 'isolated';
  return refreshHookBridge(paths);
}

/**
 * One bridge file serves every Claude folder, so the boot refresh runs when
 * ANY of them references it: the first target whose answer is not
 * 'not-installed' decides.
 */
export function refreshHookBridgeAtBootFor(targets: ReadonlyArray<{ paths: SetupHooksPaths }>): BridgeRefreshOutcome | 'isolated' {
  let outcome: BridgeRefreshOutcome | 'isolated' = 'not-installed';
  for (const t of targets) {
    outcome = refreshHookBridgeAtBoot(t.paths);
    if (outcome !== 'not-installed') break;
  }
  return outcome;
}

/** Whether this settings.json's wmux entries run the copy at `copy`. */
function entriesNameCopy(settingsPath: string, copy: string): boolean {
  const load = loadSettings(settingsPath);
  return !load.corrupted && wmuxLeaves(load.settings).some((leaf) => leafForm(leaf) === 'native' && nativeLeafCopy(leaf) === copy);
}

/**
 * refreshClaudeNativeAtBoot for every Claude folder. They share one copy, so
 * it is refreshed once, judged against the first target whose entries name
 * it (else the first target, whose answer then says why nothing ran).
 */
export async function refreshClaudeNativeAtBootFor(
  targets: ReadonlyArray<{ paths: SetupHooksPaths }>,
  bridge: BridgeRefreshOutcome | 'isolated',
): Promise<NativeCopyRefreshOutcome> {
  if (targets.length === 0) return 'not-installed';
  const copy = claudeHookCopyPath(targets[0].paths.bridgeDest);
  const user = targets.find((t) => {
    try { return entriesNameCopy(t.paths.settingsPath, copy); } catch { return false; }
  }) ?? targets[0];
  return refreshClaudeNativeAtBoot(user.paths, bridge);
}

/** What a boot-time refresh of the wmux-claude-hook copy did. */
export type NativeCopyRefreshOutcome =
  | 'refreshed'     // the shipped build passed and took the copy's place
  | 'restored'      // native entries named a copy that was gone; the shipped build passed and is there again
  | 'missing'       // native entries name a copy that is gone, and it could not be put back: every Claude hook fails
  | 'up-to-date'    // the copy is the shipped build already
  | 'kept'          // the shipped build did not pass (or could not be put in place); the copy stays
  | 'not-installed' // no copy of wmux's there, and no native entry names it: nothing is installed at boot
  | 'no-source'     // this build ships none
  | 'runtime-node'  // ~/.wmux/hooks/claude-runtime says node: the copy is not run; an install refreshes it
  | 'not-in-use'    // no native entry names the copy: an install refreshes it
  | 'stale-bridge'  // the bridge refresh did not leave this build's bridge in place, so a new copy would pin a bridge that is not there
  | 'isolated';     // WMUX_DATA_SUFFIX set: the copy is the installed wmux's

/**
 * Bring the copy the Claude entries run up to the shipped build at boot, as
 * refreshHookBridge does for the bridge beside it. Call this after it, with
 * its outcome: a new copy pins this build's bridge, so it is refreshed only
 * once that bridge is in place. Only a copy wmux installed and native entries
 * name is refreshed, through the same stage, probe and swap as an install; it
 * never writes settings.json. A copy that is gone (deleted by the user or an
 * antivirus) is put back only while native entries name it, since every hook
 * fails without it; otherwise none is installed where there is none.
 */
export async function refreshClaudeNativeAtBoot(
  paths: SetupHooksPaths,
  bridge: BridgeRefreshOutcome | 'isolated',
): Promise<NativeCopyRefreshOutcome> {
  if (dataSuffix() !== '') return 'isolated';
  const copy = claudeHookCopyPath(paths.bridgeDest);
  let before: Buffer;
  try {
    before = fs.readFileSync(copy);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || !entriesNameCopy(paths.settingsPath, copy)) return 'not-installed';
    return (await restoreClaudeNative(paths, copy, bridge)) ? 'restored' : 'missing';
  }
  if (!before.includes(Buffer.from(NATIVE_HOOKS_MARKER))) return 'not-installed';
  if (!paths.nativeSource || !fs.existsSync(paths.nativeSource)) return 'no-source';
  if (readClaudeRuntime(path.dirname(paths.bridgeDest)) === 'node') return 'runtime-node';
  if (!entriesNameCopy(paths.settingsPath, copy)) return 'not-in-use';
  if (bridge !== 'refreshed' && bridge !== 'up-to-date') return 'stale-bridge';
  const plan = await planClaudeNative(paths, { suffixed: false });
  let after: Buffer | null = null;
  try { after = fs.readFileSync(copy); } catch { /* reported as kept */ }
  let shipped: Buffer | null = null;
  try { shipped = fs.readFileSync(paths.nativeSource); } catch { /* reported as kept */ }
  if (!plan.binary || !after || !shipped || !after.equals(shipped)) return 'kept';
  return after.equals(before) ? 'up-to-date' : 'refreshed';
}

/** Put back the copy native entries name, through the same staging and probe
 *  as an install. True when the shipped build is in place. */
async function restoreClaudeNative(paths: SetupHooksPaths, copy: string, bridge: BridgeRefreshOutcome | 'isolated'): Promise<boolean> {
  // A new copy pins this build's bridge.
  if (bridge !== 'refreshed' && bridge !== 'up-to-date') return false;
  if (!paths.nativeSource || !fs.existsSync(paths.nativeSource)) return false;
  try {
    const plan = await planClaudeNative(paths, { suffixed: false });
    return plan.binary !== null && fs.readFileSync(copy).equals(fs.readFileSync(paths.nativeSource));
  } catch {
    return false;
  }
}

// ----- Remove -------------------------------------------------------------

export interface RemoveOutcome {
  ok: boolean;
  settingsPath: string;
  settingsExisted: boolean;
  /** Number of wmux hook groups removed. */
  removed: number;
  error: string | null;
}

export function removeHooks(paths: SetupHooksPaths): RemoveOutcome {
  const load = loadSettings(paths.settingsPath);
  if (!load.exists) {
    return { ok: true, settingsPath: paths.settingsPath, settingsExisted: false, removed: 0, error: null };
  }
  if (load.corrupted) {
    return {
      ok: false,
      settingsPath: paths.settingsPath,
      settingsExisted: true,
      removed: 0,
      error:
        `settings.json at ${paths.settingsPath} is not valid JSON — aborting to avoid ` +
        `overwriting your Claude Code config. Fix or remove the file and re-run.`,
    };
  }

  const settings = load.settings;
  const removed = stripWmuxHooks(settings);
  if (removed > 0) {
    writeJsonAtomic(paths.settingsPath, settings, { keepBom: true });
  }
  return { ok: true, settingsPath: paths.settingsPath, settingsExisted: true, removed, error: null };
}

// ----- Status -------------------------------------------------------------

/** Feature-oriented status entry: what the user cares about ("does the approval
 *  card work?"), not which hook event name is registered. */
export interface HookFeatureStatus {
  /** 'ok' when the hook(s) backing this feature are installed, 'off' when they
   *  are not, 'stale' when an installed marketplace plugin OWNS them but is too
   *  old to register them — the feature is off, and `wmux setup-hooks` is the
   *  wrong fix for it (the plugin path deliberately removes wmux's own hooks). */
  state: 'ok' | 'off' | 'stale';
  /** Human-readable explanation; includes the fix command when not 'ok'. */
  detail: string;
}

export interface StatusOutcome {
  settingsPath: string;
  settingsExists: boolean;
  settingsCorrupted: boolean;
  /** wmux hook events currently present in settings.json. */
  installedEvents: HookEvent[];
  /**
   * #970 — the hook profile settings.json is on, derived from the installed
   * specs. 'signals-only' means the wide PreToolUse gate was deliberately not
   * installed, so `features.permissionGate` being 'off' is a configuration and
   * not a defect.
   */
  profile: HookProfile;
  bridgeDest: string;
  bridgeExists: boolean;
  bridgeSource: string | null;
  /** True when the copied bridge differs from the bundled source (stale). */
  bridgeStale: boolean;
  /**
   * True when BOTH this settings.json install and the marketplace plugin appear
   * active — each turn would then fire double signals. Best-effort detection.
   */
  pluginAlsoInstalled: boolean;
  /**
   * Feature-oriented status — the primary surface for users, who ask "does the
   * approval card work?" not "is PreToolUse registered?". `installedEvents`
   * remains the effective settings.json view for scripts; `features` also
   * accounts for hooks supplied by an active marketplace plugin.
   * `permissionGate` reports the wide PreToolUse gate hook (#783); it shares an
   * event with the approval card, so features are resolved per SPEC, not per
   * event.
   */
  features: {
    conversationRead: HookFeatureStatus;
    approvalCard: HookFeatureStatus;
    turnStart: HookFeatureStatus;
    turnEnd: HookFeatureStatus;
    permissionPrompt: HookFeatureStatus;
    permissionGate: HookFeatureStatus;
  };
  /**
   * #2404 — every hook this build installs for `profile`, each checked against
   * settings.json (see `hookSetStatus`). Empty when the settings file is
   * corrupt or an active marketplace plugin owns the hooks: its hooks.json is
   * Claude Code's to update, and settings.json then holds none by design.
   */
  hooks: HookSpecStatus[];
  /**
   * #2404 — settings.json holds a wmux install whose hook set is older than
   * this build's: some expected hook is missing or outdated. `updateHooks`
   * (Settings › Update) or a bare `wmux setup-hooks` brings it up to date.
   */
  updateAvailable: boolean;
  /** True when the wmux-claude-hook copy passed its self-test for this
   *  build's bridge: the entries can run it (never on Windows). */
  nativeAvailable: boolean;
  /** ~/.wmux/hooks/claude-runtime: `node` keeps the entries on node. */
  runtime: ClaudeHookRuntime;
  /** How the entries run now (see claudeHookRuntimeReport). */
  hookRuntime: ClaudeHookRuntimeReport;
}

/**
 * Locate the installed `wmux-claude-integration` marketplace plugin's directory.
 * Claude Code stores installed plugins under `~/.claude/plugins/`, but the shape
 * below that (marketplace name, cache layout) is Claude Code's business and has
 * changed before — so this walks for the directory NAME rather than assuming a
 * path. Returns null when nothing matches.
 */
function findInstalledPluginDir(settingsPath: string): string | null {
  // settingsPath is `<claudeDir>/settings.json`; the plugins live next to it.
  const claudeDir = path.dirname(settingsPath);
  const pluginsDir = path.join(claudeDir, 'plugins');
  try {
    if (!fs.existsSync(pluginsDir)) return null;
    const stack = [pluginsDir];
    let depth = 0;
    while (stack.length > 0 && depth < 5000) {
      const cur = stack.pop() as string;
      depth++;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(cur, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of entries) {
        if (!e.isDirectory()) continue;
        if (e.name === WMUX_PLUGIN_MARKER) return path.join(cur, e.name);
        stack.push(path.join(cur, e.name));
      }
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Best-effort detection of the `wmux-claude-integration` marketplace plugin.
 * We only need a heuristic for the double-signal warning, so a directory-name
 * match is enough.
 */
function detectPluginInstalled(settingsPath: string): boolean {
  return findInstalledPluginDir(settingsPath) !== null;
}

/** The version string in the installed plugin's manifest, or null when the
 *  plugin, its manifest, or the field is missing/unreadable. */
function readInstalledPluginVersion(settingsPath: string): string | null {
  const dir = findInstalledPluginDir(settingsPath);
  if (!dir) return null;
  for (const rel of [path.join('.claude-plugin', 'plugin.json'), 'plugin.json']) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(dir, rel), 'utf8'), safeReviver) as unknown;
      const version = (parsed as { version?: unknown } | null)?.version;
      if (typeof version === 'string' && version.trim()) return version.trim();
    } catch {
      // absent / unreadable / malformed — try the next location.
    }
  }
  return null;
}

/**
 * The plugin release that first registered `UserPromptSubmit` (turn start) and
 * `StopFailure` (an API-error turn end). An older installed plugin still OWNS
 * those hooks — `installHooks` removes wmux's own copies when a plugin is
 * present — so the doctor must not report the rows it cannot deliver as `ok`.
 */
const PLUGIN_TURN_HOOKS_SINCE = '0.4.0';

/** Numeric-segment compare, tolerant of suffixes ("0.4.0-beta.1" ≥ "0.4.0"). */
function versionAtLeast(version: string, minimum: string): boolean {
  const parse = (v: string): number[] =>
    v.split('.').map((seg) => Number.parseInt(seg, 10)).map((n) => (Number.isFinite(n) ? n : 0));
  const a = parse(version);
  const b = parse(minimum);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x !== y) return x > y;
  }
  return true;
}

export function statusHooks(paths: SetupHooksPaths, opts: { platform?: NodeJS.Platform } = {}): StatusOutcome {
  const platform = opts.platform ?? process.platform;
  const load = loadSettings(paths.settingsPath);
  const pluginActive =
    !load.corrupted &&
    detectPluginViaManifest(paths.settingsPath) &&
    !isPluginExplicitlyDisabled(load.settings);

  // PreToolUse now carries TWO specs (the AskUserQuestion approval hook and the
  // wide permission gate), so `installedEvents` — an event list — can no longer
  // tell the features apart: the gate hook alone would report the approval card
  // as healthy. Features read this spec-level set instead.
  const installedSpecs = load.corrupted ? new Set<string>() : installedSpecsIn(load.settings);
  const installedEvents: HookEvent[] = [];
  for (const spec of HOOK_SPECS) {
    // HOOK_SPECS carries PreToolUse twice (approval pair + gate), so dedup.
    if (installedSpecs.has(specKey(spec)) && !installedEvents.includes(spec.event)) {
      installedEvents.push(spec.event);
    }
  }
  // #970 — a corrupt settings file has no derivable profile; report the default
  // rather than inventing a 'signals-only' the operator never chose.
  const profile: HookProfile = load.corrupted ? 'full' : detectProfile(load.settings);

  const bridgeExists = fs.existsSync(paths.bridgeDest);
  let bridgeStale = false;
  if (bridgeExists && paths.bridgeSource && fs.existsSync(paths.bridgeSource)) {
    try {
      const a = fs.readFileSync(paths.bridgeDest);
      const b = fs.readFileSync(paths.bridgeSource);
      bridgeStale = !a.equals(b);
    } catch {
      bridgeStale = false;
    }
  }

  // Feature-oriented view derived from effective settings hooks plus the
  // authoritative active-plugin signal. The bundled plugin supplies
  // SessionStart, Stop/SubagentStop, and the approval-card lifecycle: its
  // PreToolUse is AskUserQuestion-scoped, while its broad PostToolUse bridge
  // promotes only AskUserQuestion completion to agent.input_answered.
  // The permission gate (#783) is its own spec on the same event, reported
  // separately below.
  const has = (e: HookEvent): boolean => installedEvents.includes(e);
  /** Spec-level presence — the approval pair and the gate share PreToolUse. */
  const hasSpec = (event: HookEvent, extraArgs?: string): boolean =>
    installedSpecs.has(specKey({ event, ...(extraArgs ? { extraArgs } : {}) }));
  const FIX = 'wmux setup-hooks';
  const featureStatus = (
    pluginSupplies: boolean,
    manualHooksSupply: boolean,
    okDetail: string,
    offDetail: string,
  ): HookFeatureStatus => {
    if (pluginSupplies) {
      return {
        state: 'ok',
        detail: `plugin-managed by ${WMUX_PLUGIN_MARKER}: ${okDetail}`,
      };
    }
    return manualHooksSupply
      ? { state: 'ok', detail: okDetail }
      : { state: 'off', detail: offDetail };
  };
  // An installed plugin OWNS the hooks it registers — `installHooks` removes
  // wmux's own settings.json copies when it detects one — so a plugin too old to
  // register the turn hooks turns those features silently OFF, and `wmux
  // setup-hooks` is the wrong fix for it. Read the manifest and say so instead.
  // An unreadable version stays `ok`: the plugin layout is Claude Code's to
  // change, and reporting every install as stale because our path guess missed
  // would be worse than the bug.
  const pluginVersion = pluginActive ? readInstalledPluginVersion(paths.settingsPath) : null;
  const pluginTurnHooks =
    pluginVersion === null || versionAtLeast(pluginVersion, PLUGIN_TURN_HOOKS_SINCE);
  const staleDetail = (hooks: string): string =>
    `plugin ${pluginVersion ?? '?'} is older than ${PLUGIN_TURN_HOOKS_SINCE} and registers no ${hooks}`
    + ' — run `/plugin update` in Claude Code';
  const pluginFeatures = {
    conversationRead: pluginActive,
    approvalCard: pluginActive,
    turnStart: pluginActive && pluginTurnHooks,
    turnEnd: pluginActive && pluginTurnHooks,
  };
  /** A row an INSTALLED-but-old plugin owns and cannot deliver. */
  const staleRow = (hooks: string): HookFeatureStatus | null =>
    pluginActive && !pluginTurnHooks ? { state: 'stale', detail: staleDetail(hooks) } : null;
  const features = {
    conversationRead: featureStatus(
      pluginFeatures.conversationRead,
      has('SessionStart'),
      'SessionStart → transcript binding on session start',
      `SessionStart missing → run \`${FIX}\``,
    ),
    approvalCard: featureStatus(
      pluginFeatures.approvalCard,
      // The AskUserQuestion-scoped pair specifically — the wide gate hook lives
      // on the same event and must never stand in for it.
      hasSpec('PreToolUse') && hasSpec('PostToolUse'),
      'PreToolUse + PostToolUse (AskUserQuestion) → card create + expire',
      `PreToolUse/PostToolUse:AskUserQuestion missing → run \`${FIX}\``,
    ),
    // Turn START — the hook that makes the pane's `running` state precise
    // instead of a byte-rate guess. Without it the pane still works, it just
    // falls back to the activity heuristic (amber only after enough output).
    turnStart: staleRow('UserPromptSubmit') ?? featureStatus(
      pluginFeatures.turnStart,
      has('UserPromptSubmit'),
      'UserPromptSubmit → pane turns running the moment a prompt is submitted',
      `UserPromptSubmit missing → run \`${FIX}\``,
    ),
    // StopFailure joins the row rather than getting one of its own: it is the
    // same turn end reported over a different hook, and an install that has
    // Stop but not StopFailure is missing turn ends — exactly what this row is
    // for. Splitting it out would let the row read `ok` while API-error turns
    // still left the pane amber.
    turnEnd: staleRow('StopFailure') ?? featureStatus(
      pluginFeatures.turnEnd,
      has('Stop') && has('StopFailure') && has('SubagentStop'),
      'Stop + StopFailure + SubagentStop → turn-end nudge',
      `Stop/StopFailure/SubagentStop missing → run \`${FIX}\``,
    ),
    // #783 — the gate ships with its own wide PreToolUse hook, so this is a
    // real install state now, not a placeholder. It arms only while an
    // answering surface is up (`wmux web`); the detail says so, because a hook
    // that is installed and dormant would otherwise read as broken.
    // #970 — and an ABSENT gate is now two states, not one. On the signals-only
    // profile it is the operator's choice, so the detail names the profile and
    // offers the way back rather than calling it missing. The old copy encoded
    // "the gate is required" as a string — an answer to a design question that
    // had not been asked yet.
    // #2390 — PermissionRequest records the dialog, and the permission_prompt
    // Notification is what raises "needs you". An install from before #2390
    // has the first and not the second, so the row needs both.
    permissionPrompt: featureStatus(
      pluginActive,
      hasSpec('PermissionRequest') && hasSpec('Notification'),
      'PermissionRequest + Notification (permission_prompt) → needs you on a permission dialog',
      `PermissionRequest/Notification:permission_prompt missing → run \`${FIX}\``,
    ),
    permissionGate: featureStatus(
      pluginActive,
      hasSpec('PreToolUse', PERMISSION_GATE_SPEC.extraArgs),
      'PreToolUse (all tools) → remote approval while `wmux web` is running',
      profile === 'signals-only'
        ? 'signals-only profile — no wmux hook runs per tool call; ' +
          `\`${FIX} --with-gate\` to enable remote approvals`
        : `PreToolUse permission gate missing → run \`${FIX}\``,
    ),
  };

  // The form an install would write now: the copy where it passed and the
  // runtime is native, else node; an isolated instance writes node only, and
  // on Windows so does one that found a Claude Code too old for exec form
  // (recorded by that install). A hook in the other form is outdated.
  const nativeAvailable = claudeNativeAvailable(paths.bridgeDest, paths.bridgeSource, platform);
  const runtime = readClaudeRuntime(path.dirname(paths.bridgeDest));
  const execRefused = platform === 'win32' && readExecRefusal(path.dirname(paths.bridgeDest)) !== null;
  const form: HookCommandForm = nativeAvailable && runtime === 'native' && dataSuffix() === '' && !execRefused ? 'native' : 'node';
  const hookRows = load.corrupted || pluginActive ? [] : hookSetStatus(load.settings, form).hooks;

  return {
    settingsPath: paths.settingsPath,
    settingsExists: load.exists,
    settingsCorrupted: load.corrupted,
    installedEvents,
    profile,
    hooks: hookRows,
    updateAvailable: installedEvents.length > 0 && hookRows.some((h) => h.state !== 'ok'),
    bridgeDest: paths.bridgeDest,
    bridgeExists,
    bridgeSource: paths.bridgeSource,
    bridgeStale,
    pluginAlsoInstalled: detectPluginInstalled(paths.settingsPath),
    features,
    nativeAvailable,
    runtime,
    hookRuntime: claudeHookRuntimeReport(paths, { settings: load.corrupted ? {} : load.settings, nativeAvailable, runtime, platform }),
  };
}

/**
 * How the Claude hook entries run, for `wmux doctor` and `setup-hooks --status`:
 *   native        the copy, which passed its self-test for the bridge beside it
 *                 (warn: no bridge beside it, or no self-test recorded)
 *   node          `node <bridge>` (the copy, when it passes, is an Update away)
 *   runtime-node  node, as ~/.wmux/hooks/claude-runtime says
 *   mixed         some entries one form, some the other
 *   copy-missing  native entries name a copy that is gone: every hook fails
 *   copy-failed   native entries name a copy recorded as failing its self-test
 *   pin-mismatch  the bridge beside the copy is not the one it pins: each run
 *                 hands over to node
 *   kill-switch   native-disabled beside the copy: each run hands over to node
 *   node-missing  a hand-over (a pin mismatch, the kill switch) with no node
 *                 on PATH: the runs stay native
 *   none          no wmux entries in settings.json
 * Runs nothing.
 */
export type ClaudeHookRuntimeState =
  | 'native' | 'node' | 'runtime-node' | 'mixed' | 'copy-missing'
  | 'copy-failed' | 'pin-mismatch' | 'kill-switch' | 'node-missing' | 'none';

export interface ClaudeHookRuntimeReport {
  state: ClaudeHookRuntimeState;
  severity: 'ok' | 'warn' | 'fail';
  detail: string;
  /** The copy the native entries name; absent when none is native. */
  copy?: string;
}

/** Every wmux leaf in settings.json's hooks. */
function wmuxLeaves(settings: Record<string, unknown>): unknown[] {
  const hooks = settings.hooks;
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) return [];
  return Object.values(hooks as Record<string, unknown>)
    .filter(Array.isArray)
    .flatMap((groups) => (groups as unknown[]).filter(isWmuxGroup))
    .flatMap((g) => ((g as HookGroup).hooks as unknown[]).filter(isWmuxLeaf));
}

/** True when `node` is an executable file on this PATH. */
export function nodeOnPath(env: NodeJS.ProcessEnv = process.env): boolean {
  const names = process.platform === 'win32' ? ['node.exe'] : ['node'];
  for (const dir of (env.PATH ?? '').split(path.delimiter)) {
    for (const name of names) {
      try {
        fs.accessSync(path.join(dir, name), fs.constants.X_OK);
        return true;
      } catch { /* next */ }
    }
  }
  return false;
}

export function claudeHookRuntimeReport(
  paths: SetupHooksPaths,
  opts: {
    platform?: NodeJS.Platform;
    hasNode?: () => boolean;
    /** What statusHooks already read, so settings.json is not read twice. */
    settings?: Record<string, unknown>;
    nativeAvailable?: boolean;
    runtime?: ClaudeHookRuntime;
  } = {},
): ClaudeHookRuntimeReport {
  const platform = opts.platform ?? process.platform;
  const leaves = wmuxLeaves(opts.settings ?? loadSettings(paths.settingsPath).settings);
  const native = leaves.filter((leaf) => leafForm(leaf) === 'native');
  const named = native.length > 0 ? nativeLeafCopy(native[0]) : null;
  const report = (state: ClaudeHookRuntimeState, severity: ClaudeHookRuntimeReport['severity'], detail: string): ClaudeHookRuntimeReport =>
    ({ state, severity, detail, ...(named ? { copy: named } : {}) });
  if (leaves.length === 0) return report('none', 'ok', 'no wmux hook entries in settings.json');
  if (native.length > 0 && native.length < leaves.length) {
    return report('mixed', 'warn', `${native.length} of ${leaves.length} entries run the native copy, the rest node; \`wmux setup-hooks\` writes one form`);
  }
  if (native.length === 0) {
    if ((opts.runtime ?? readClaudeRuntime(path.dirname(paths.bridgeDest))) === 'node') {
      return report('runtime-node', 'ok', 'node, as ~/.wmux/hooks/claude-runtime says (`wmux setup-hooks --runtime native` turns it back)');
    }
    const refused = platform === 'win32' ? readExecRefusal(path.dirname(paths.bridgeDest)) : null;
    if (refused) return report('node', 'ok', `node: ${refused}; \`wmux setup-hooks\` checks again once it is updated`);
    return (opts.nativeAvailable ?? claudeNativeAvailable(paths.bridgeDest, paths.bridgeSource, platform))
      ? report('node', 'ok', 'node; the native copy passed its self-test, so Update or `wmux setup-hooks` moves them to it')
      : report('node', 'ok', 'node');
  }
  const copy = named as string;
  const judged = judgeClaudeCopy(copy);
  if (judged === 'missing') return report('copy-missing', 'fail', `${copy} is gone, so every hook fails; run \`wmux setup-hooks\``);
  if (judged === 'fail') return report('copy-failed', 'fail', `${copy} is recorded as failing its self-test; run \`wmux setup-hooks\``);
  const hasNode = (opts.hasNode ?? nodeOnPath)();
  if (fs.existsSync(path.join(path.dirname(copy), CLAUDE_KILL_SWITCH_FILE))) {
    if (judged !== 'no-bridge' && hasNode) return report('kill-switch', 'ok', `native-disabled is set beside ${copy}: each run hands over to node`);
    const why = judged === 'no-bridge' ? 'there is no bridge beside it' : 'there is no node on PATH';
    return report('node-missing', 'warn', `native-disabled is set beside ${copy}, but ${why}: the runs stay native`);
  }
  if (judged === 'pass') return report('native', 'ok', `native: ${copy}`);
  if (judged === 'unchecked') {
    return report('native', 'warn', `native: ${copy}, but no self-test is recorded for these bytes; \`wmux setup-hooks --reprobe\` checks it`);
  }
  if (judged === 'no-bridge') {
    return report('native', 'warn', `native: ${copy}, with no bridge beside it: nothing can hand the runs over to node; \`wmux setup-hooks\` puts it back`);
  }
  return hasNode
    ? report('pin-mismatch', 'warn', `the bridge beside ${copy} is not the one it was made from: each run hands over to node; \`wmux setup-hooks\` brings them in step`)
    : report('node-missing', 'warn', `the bridge beside ${copy} is not the one it was made from and there is no node on PATH: the runs stay native against it`);
}

/**
 * #970 — is the wide PreToolUse permission gate hook actually installed?
 *
 * `wmux web --allow-input` is the only thing that ARMS the gate, which makes it
 * the only place that can catch the signals-only mismatch. Without the hook no
 * tool call ever reaches the broker, so the phone simply never rings: there is
 * no error, no log line, and no timeout anywhere to notice — the failure is
 * silent, which is strictly worse than a loud one.
 *
 * Deliberately cheaper than `statusHooks`: a settings read plus the plugin
 * manifest, with no `plugins/` directory walk, no bridge byte-compare, and no
 * `findBridgeSource` upward walk — it takes the settings path alone rather than
 * a full `SetupHooksPaths`, because that is all it reads. This runs on a
 * user-facing startup path.
 *
 * A corrupt settings.json returns FALSE. We cannot prove the gate is there, and
 * a false "armed" reading is exactly the outcome this guard exists to prevent.
 */
export function isPermissionGateInstalled(settingsPath: string = hookTargets({ action: 'status' }).targets[0].settingsPath): boolean {
  const load = loadSettings(settingsPath);
  if (load.corrupted) return false;
  // An active marketplace plugin supplies the gate from its own hooks.json,
  // where it is not optional — settings.json will be empty of wmux hooks then.
  if (detectPluginViaManifest(settingsPath) && !isPluginExplicitlyDisabled(load.settings)) {
    return true;
  }
  const hooks = load.settings.hooks;
  const groups = hooks && typeof hooks === 'object' && !Array.isArray(hooks)
    ? (hooks as Record<string, unknown>)[PERMISSION_GATE_SPEC.event]
    : undefined;
  if (!Array.isArray(groups)) return false;
  const leaves = groups
    .filter((g) => isEffectiveWmuxGroupForSpec(g, PERMISSION_GATE_SPEC))
    .flatMap((g) => ((g as HookGroup).hooks as unknown[]).filter((leaf) => isWmuxLeafWithTail(leaf, PERMISSION_GATE_SPEC)));
  // A native leaf counts only when its copy is known to run, itself or by
  // handing over to the node bridge beside it, which answers the decision.
  // One hash of the copy per call: this runs once, as `wmux web` starts.
  return leaves.some((leaf) => leafForm(leaf) === 'node' || nativeLeafRuns(leaf));
}

/** The copy a native leaf names can be executed and passed its self-test,
 *  for the bridge beside it or another (a run then hands over to that
 *  bridge). No bridge beside it, or no recorded self-test, does not count.
 *  Runs nothing. */
function nativeLeafRuns(leaf: unknown): boolean {
  const copy = nativeLeafCopy(leaf);
  if (!copy) return false;
  try {
    fs.accessSync(copy, fs.constants.X_OK);
  } catch {
    return false;
  }
  const judged = judgeClaudeCopy(copy);
  return judged === 'pass' || judged === 'pin-mismatch';
}

// ----- Printing -----------------------------------------------------------

function printInstall(outcome: InstallOutcome, jsonMode: boolean): void {
  if (jsonMode) {
    console.log(JSON.stringify(outcome, null, 2));
    return;
  }
  if (!outcome.ok) {
    if (outcome.error) console.error(outcome.error);
    return;
  }
  if (outcome.pluginDetected) {
    console.log('Detected the wmux-claude-integration plugin — it already registers these hooks.');
    console.log('Skipped writing settings.json hook entries to avoid double signals.');
    if (outcome.warning) console.warn(outcome.warning);
    if (outcome.removedForPlugin > 0) {
      console.log(
        `Removed ${outcome.removedForPlugin} duplicate wmux hook entr${outcome.removedForPlugin === 1 ? 'y' : 'ies'} from ${outcome.settingsPath}.`,
      );
      console.log('Restart your Claude Code session for the change to take effect.');
    } else {
      console.log('No duplicate wmux hook entries in settings.json — nothing to change.');
    }
    return;
  }
  console.log(`Copied bridge → ${outcome.bridgeDest}`);
  console.log(`Updated settings → ${outcome.settingsPath}`);
  console.log(`Installed hooks for: ${outcome.events.join(', ')}`);
  if (outcome.native !== undefined) {
    console.log(outcome.native ? `Hooks run: ${outcome.native}` : `Hooks run: node (${outcome.nativeReason ?? 'no native copy'})`);
  }
  console.log(
    outcome.profile === 'signals-only'
      ? 'Profile: signals-only — no wmux hook runs per tool call. Remote approvals are OFF; '
        + 'run `wmux setup-hooks --with-gate` to enable them.'
      : 'Profile: full — the PreToolUse permission gate is installed; it arms under '
        + '`wmux web --allow-input`.',
  );
  if (outcome.warning) console.warn(outcome.warning);
  console.log('Restart your Claude Code session for the hooks to take effect.');
}

function printRemove(outcome: RemoveOutcome, jsonMode: boolean): void {
  if (jsonMode) {
    console.log(JSON.stringify(outcome, null, 2));
    return;
  }
  if (!outcome.ok) {
    if (outcome.error) console.error(outcome.error);
    return;
  }
  if (!outcome.settingsExisted) {
    console.log(`No settings file at ${outcome.settingsPath} — nothing to remove.`);
    return;
  }
  if (outcome.removed === 0) {
    console.log('No wmux hooks found in settings.json — nothing changed.');
    return;
  }
  console.log(`Removed ${outcome.removed} wmux hook entr${outcome.removed === 1 ? 'y' : 'ies'} from ${outcome.settingsPath}`);
  console.log('Restart your Claude Code session for the change to take effect.');
}

function printStatus(outcome: StatusOutcome, jsonMode: boolean): void {
  if (jsonMode) {
    console.log(JSON.stringify(outcome, null, 2));
    return;
  }

  // Feature table first — users ask "does the approval card work?", not "which
  // hook event names are registered?". Each row shows state + how to fix it on
  // one line (#781).
  const featureRows: Array<[string, HookFeatureStatus]> = [
    ['conversation read', outcome.features.conversationRead],
    ['approval card', outcome.features.approvalCard],
    ['turn-start signal', outcome.features.turnStart],
    ['turn-end signal', outcome.features.turnEnd],
    ['permission prompt', outcome.features.permissionPrompt],
    ['permission gate', outcome.features.permissionGate],
  ];
  for (const [label, f] of featureRows) {
    const tag = f.state === 'ok' ? 'OK ' : f.state === 'stale' ? 'STALE' : 'OFF';
    console.log(`${label.padEnd(18)} ${tag}  ${f.detail}`);
  }
  const runtimeTag = { ok: 'OK ', warn: 'WARN', fail: 'FAIL' }[outcome.hookRuntime.severity];
  console.log(`${'hook runtime'.padEnd(18)} ${runtimeTag}  ${outcome.hookRuntime.detail}`);

  // #2404 — the hook set itself, one line per hook this build expects, so a
  // hook a newer build added reads as missing instead of hiding behind a
  // feature row that predates it.
  if (outcome.hooks.length > 0) {
    console.log('');
    console.log(`hooks (${outcome.profile} profile):`);
    for (const h of outcome.hooks) {
      const tag = h.state === 'ok' ? 'OK' : h.state === 'outdated' ? 'OUTDATED' : 'MISSING';
      console.log(`  ${h.label.padEnd(36)} ${tag}`);
    }
    if (outcome.updateAvailable) {
      console.log(
        'update:   this install is older than the hook set this build expects — run ' +
          '`wmux setup-hooks` or click Update in Settings › Claude Code › Setup',
      );
    }
  }

  console.log('');
  if (outcome.settingsCorrupted) {
    console.log(`settings: ${outcome.settingsPath} (UNPARSEABLE — fix before installing)`);
  } else if (outcome.installedEvents.length > 0) {
    console.log(
      `settings: ${outcome.settingsPath} (profile: ${outcome.profile}; ` +
        `hooks: ${outcome.installedEvents.join(', ')})`,
    );
  } else {
    console.log(`settings: ${outcome.settingsPath} (wmux hooks NOT installed)`);
  }

  if (!outcome.bridgeExists) {
    console.log(`bridge:   not copied yet (${outcome.bridgeDest})`);
  } else if (outcome.bridgeStale) {
    console.log(`bridge:   ${outcome.bridgeDest} (STALE — re-run \`wmux setup-hooks\` to refresh)`);
  } else {
    console.log(`bridge:   ${outcome.bridgeDest} (up to date)`);
  }

  if (outcome.pluginAlsoInstalled && outcome.installedEvents.length > 0) {
    console.warn(
      'WARNING: the wmux-claude-integration plugin is ALSO installed. Each turn ' +
        'will fire double signals (hook-vs-hook is not deduped). Use only one — ' +
        'either uninstall the plugin or run `wmux setup-hooks --remove`.',
    );
  }
}

// ----- Aggregate lifecycle integration printing ----------------------------

interface PrintableAssetStatus {
  sourcePath: string | null;
  destinationPath: string;
  state: string;
  error: string | null;
}

/**
 * Probe `codex --version` for the #1107 hooks floor (0.141.0, bisected — older
 * builds parse the hooks block, advertise the feature, and silently fire
 * nothing). Best-effort: a failed probe returns null and the hooks block is
 * NOT written, because an unprovable Codex is indistinguishable from one that
 * would silently ignore the hook. Through runCli: on Windows, where npm
 * installs the CLI as codex.cmd, it resolves the shim on PATH and runs it
 * through cross-spawn, never `shell: true` (Node 24 warns on every such spawn,
 * DEP0190).
 */
export async function probeCodexVersion(run: typeof runCli = runCli): Promise<string | null> {
  try {
    const output = (await run('codex', ['--version'], { timeoutMs: 5000, maxBuffer: 64 * 1024 })).trim();
    return output || null;
  } catch {
    return null;
  }
}

function printAssetStatus(label: string, asset: PrintableAssetStatus): void {
  switch (asset.state) {
    case 'current':
      console.log(`${label}: ${asset.destinationPath} (up to date)`);
      break;
    case 'missing':
      console.log(`${label}: NOT installed (${asset.destinationPath})`);
      break;
    case 'stale':
      console.log(`${label}: ${asset.destinationPath} (STALE — re-run \`wmux setup-hooks\`)`);
      break;
    case 'foreign':
      console.warn(`${label}: CONFLICT — ${asset.destinationPath} is not wmux-owned; left untouched`);
      break;
    case 'source-missing':
      console.log(`${label}: bundled source unavailable; reinstall or rebuild wmux`);
      break;
    default:
      console.log(`${label}: ERROR${asset.error ? ` — ${asset.error}` : ''}`);
      break;
  }
}

function printAssetInstall(
  label: string,
  asset: PrintableAssetStatus & { action: 'none' | 'installed' | 'refreshed' },
): void {
  if (asset.action === 'installed') {
    console.log(`${label}: installed → ${asset.destinationPath}`);
  } else if (asset.action === 'refreshed') {
    console.log(`${label}: refreshed → ${asset.destinationPath}`);
  } else {
    printAssetStatus(label, asset);
  }
}

/**
 * The #1107 approve-then-verify print. Codex will not run a hook the operator
 * has not trusted AND SAYS NOTHING when it hasn't — so a written block must
 * never read as done. 'active' is the only "working" verdict, and it is
 * earned by the bridge actually firing, not by the file existing.
 */
function printCodexHooksInstall(result: {
  codexHooks: { configPath: string; skipped: string | null; wrote: boolean } | null;
}): void {
  const hooks = result.codexHooks;
  if (!hooks) {
    // Not probed (or the bridge asset could not be installed) — say that
    // rather than implying the lane is set up.
    console.log('codex hooks: not registered (bridge unavailable or version not probed)');
    return;
  }
  if (hooks.skipped === 'absent') {
    console.log(`codex hooks: Codex config not found (${hooks.configPath})`);
  } else if (hooks.skipped === 'foreign') {
    console.warn(`codex hooks: CONFLICT in ${hooks.configPath}; existing [[hooks]] left untouched`);
  } else if (hooks.skipped === 'manual') {
    console.warn(
      `codex hooks: the wmux block in ${hooks.configPath} cannot be bounded safely (end marker ` +
      'missing, or other config interleaved with it); remove it by hand and re-run',
    );
  } else if (hooks.skipped === 'malformed') {
    console.warn(`codex hooks: malformed config left untouched (${hooks.configPath})`);
  } else if (hooks.skipped === 'unsupported-version') {
    console.warn(
      'codex hooks: NOT registered — codex-cli is below 0.141.0, the version below which ' +
      'hooks parse but silently never fire (panes stay on screen detection)',
    );
  } else if (hooks.skipped === 'version-unknown') {
    console.warn(
      'codex hooks: NOT registered — could not determine the codex-cli version (fail closed)',
    );
  } else {
    console.log(`codex hooks: block ${hooks.wrote ? 'written' : 'already present'} in ${hooks.configPath}`);
    console.log(
      'codex hooks: WRITTEN ≠ INSTALLED — start Codex and approve the wmux hooks when it ' +
      'asks; until then Codex silently runs nothing. Verify with `wmux setup-hooks --status`.',
    );
  }
}

function printCodexHooksStatus(status: {
  configPath: string;
  configExists: boolean;
  state: string;
  path: string | null;
  lastFiredAt: string | null;
}): void {
  if (!status.configExists || status.state === 'none') {
    console.log(`codex hooks: not registered (${status.configPath})`);
  } else if (status.state === 'active') {
    console.log(`codex hooks: ACTIVE — bridge fired${status.lastFiredAt ? ` (last ${status.lastFiredAt})` : ''}`);
  } else if (status.state === 'written') {
    console.warn(
      'codex hooks: WRITTEN but NOT trusted — Codex will not run them and will not say so. ' +
      'Start Codex, approve the wmux hooks, then re-check; panes stay on screen detection until then.',
    );
  } else if (status.state === 'stale') {
    console.warn(status.path
      ? `codex hooks: STALE (${status.path}) — re-run \`wmux setup-hooks\``
      : `codex hooks: STALE — the wmux block in ${status.configPath} cannot be bounded safely; ` +
        'remove it by hand and re-run `wmux setup-hooks`');
  } else if (status.state === 'foreign') {
    console.warn(`codex hooks: CONFLICT — foreign [[hooks]] in ${status.configPath} left untouched`);
  } else if (status.state === 'malformed') {
    console.warn(`codex hooks: MALFORMED config left untouched (${status.configPath})`);
  }
}

// ----- Dispatch -----------------------------------------------------------

/**
 * `wmux setup-hooks --agent <flavour> [--remove | --status | --reprobe]` — the shared
 * Claude-compatible hook bridge for one CLI (#1904). Only flavours with a wired
 * installer are accepted; the rest are documented in
 * integrations/shared/README.md and set up by hand.
 */
async function handleCompatAgentHooks(
  args: string[],
  agentIndex: number,
  mode: { remove: boolean; status: boolean },
  jsonMode: boolean,
): Promise<void> {
  const flavours = await import('../../shared/hooks/hookFlavours');
  const installer = await import('../../shared/hooks/compatHookInstall');
  const flavour = args[agentIndex + 1];
  const wired = flavours.COMPAT_HOOK_FLAVOUR_IDS.filter((id) => {
    const install = flavours.COMPAT_HOOK_FLAVOURS[id].install;
    const strategy = install?.strategy;
    return strategy === 'owned-file' || strategy === 'owned-groups-file' || strategy === 'owned-module' || strategy === 'toml-hooks'
      || (install?.strategy === 'settings-hooks-key' && install.wired);
  });
  if (!flavours.isCompatHookFlavourId(flavour) || !wired.includes(flavour)) {
    console.error(
      `--agent needs one of: ${wired.join(', ')}. Other Claude-compatible CLIs are set up by hand; ` +
      'see integrations/shared/README.md.',
    );
    process.exit(1);
    return;
  }
  const known = new Set(['--remove', '--status', '--reprobe']);
  const unknown = args.filter((a, i) => i !== agentIndex && i !== agentIndex + 1 && !known.has(a));
  if (unknown.length > 0) {
    console.error(`Unknown argument(s) with --agent: ${unknown.join(', ')}. Run 'wmux setup-hooks --help' for usage.`);
    process.exit(1);
    return;
  }
  const reprobe = args.includes('--reprobe');
  if (reprobe && (mode.remove || mode.status)) {
    console.error('--reprobe goes with an install, not with --remove or --status.');
    process.exit(1);
    return;
  }

  const paths = installer.resolveCompatHookPaths(os.homedir(), __dirname);
  if (mode.status) {
    const outcome = installer.statusCompatHooks(flavour, paths);
    if (jsonMode) {
      console.log(JSON.stringify(outcome, null, 2));
    } else {
      printAssetStatus('shared hooks bridge', outcome.bridge);
      if (outcome.entry) printAssetStatus(`${flavour} entry point`, outcome.entry);
      console.log(outcome.nativeSummary);
      // Say so when an env var (COPILOT_HOME) chose the directory, so the
      // path is not mistaken for the default one.
      const install = flavours.COMPAT_HOOK_FLAVOURS[flavour].install;
      const envName = install && install.strategy !== 'settings-hooks-key' ? install.configDirEnv : null;
      const from = outcome.configDirSource === 'env' && envName ? `, from ${envName}` : '';
      console.log(`${flavour} hooks: ${outcome.config} (${outcome.configPath}${from})`);
      if (outcome.verified === 'docs') {
        console.log(`${flavour} hooks follow the CLI's published docs; wmux has not yet seen this CLI load them.`);
      }
      const versionNote = flavours.COMPAT_HOOK_FLAVOURS[flavour].versionNote;
      if (versionNote) console.log(`${flavour} hooks: ${versionNote}.`);
      if (outcome.hooksOff) console.warn(`${flavour} hooks are turned off in ${outcome.configPath} ("${outcome.hooksOff}" is false); wmux leaves that switch to you.`);
    }
    return;
  }
  if (mode.remove) {
    const outcome = installer.removeCompatHooks(flavour, paths);
    if (jsonMode) {
      console.log(JSON.stringify(outcome, null, 2));
    } else if (outcome.manualLines) {
      console.warn(`${flavour} hooks: ${outcome.configPath} could not be edited safely; left untouched. In its [hooks] table:`);
      for (const line of outcome.manualLines) console.warn(`  ${line}`);
    } else if (outcome.removed) {
      console.log(`${flavour} hooks: removed ${['toml-hooks', 'settings-hooks-key'].includes(flavours.COMPAT_HOOK_FLAVOURS[flavour].install?.strategy ?? '') ? "wmux's commands from " : ''}${outcome.configPath}`);
    } else if (outcome.before === 'foreign' || outcome.before === 'malformed') {
      console.warn(`${flavour} hooks: ${outcome.configPath} is not wmux's (${outcome.before}); left untouched`);
    } else {
      console.log(`${flavour} hooks: nothing to remove (${outcome.configPath})`);
    }
    if (!outcome.ok) process.exit(1);
    return;
  }
  const outcome = await installer.installCompatHooks(flavour, paths, { reprobe });
  if (jsonMode) {
    console.log(JSON.stringify(outcome, null, 2));
  } else {
    printAssetInstall('shared hooks bridge', outcome.bridge);
    if (outcome.nativeSummary) console.log(outcome.nativeSummary);
    if (outcome.manualLines) {
      // Never rewrite a file whose comments or layout an edit would lose.
      const where = flavours.COMPAT_HOOK_FLAVOURS[flavour].install?.strategy === 'settings-hooks-key'
        ? 'Add these under its "hooks" key, keeping your own entries in each array:'
        : 'Set these in its [hooks] table, keeping your own commands in each array:';
      console.warn(`${flavour} hooks: ${outcome.configPath} could not be edited safely; nothing written. ${where}`);
      for (const line of outcome.manualLines) console.warn(`  ${line}`);
    } else if (outcome.before === 'foreign' || outcome.before === 'malformed') {
      console.warn(`${flavour} hooks: ${outcome.configPath} is not wmux's (${outcome.before}); left untouched`);
    } else if (outcome.action === 'none' && outcome.ok) {
      console.log(`${flavour} hooks: already written (${outcome.configPath})`);
    } else if (outcome.ok) {
      console.log(`${flavour} hooks: written to ${outcome.configPath}`);
      console.log(`Restart running ${flavour} sessions so they load it. The first signal lands in ~/.wmux/${flavour}-hooks.log.`);
    } else {
      console.warn(`${flavour} hooks: not written${outcome.error ? ` (${outcome.error})` : ''}`);
    }
    if (outcome.hooksOff) console.warn(`${flavour} hooks are turned off in ${outcome.configPath} ("${outcome.hooksOff}" is false); wmux leaves that switch to you.`);
  }
  if (!outcome.ok) process.exit(1);
}

/** A target and its outcome, for --json: which folder, why it was a target, what happened. */
function targetJson<T>(r: { target: HookTarget; outcome: T }): { kind: HookTarget['kind']; label: string; settingsPath: string; outcome: T } {
  return { kind: r.target.kind, label: r.target.label, settingsPath: r.target.settingsPath, outcome: r.outcome };
}

/**
 * Runs one extra target's step. A throw there (a read-only folder: EACCES,
 * EPERM, EROFS) becomes that target's failure, so it never stops the others.
 */
function contained<T>(target: HookTarget, step: (paths: SetupHooksPaths) => T, failed: (error: string) => T): { target: HookTarget; outcome: T } {
  try {
    return { target, outcome: step(target.paths) };
  } catch (err) {
    return { target, outcome: failed(err instanceof Error ? err.message : String(err)) };
  }
}

/** One extra target's line after the primary's usual report. */
function printTargetLine(target: HookTarget, summary: string, failed: boolean): void {
  (failed ? console.warn : console.log)(`also ${target.label}: ${summary} (${target.settingsPath})`);
}

/** An install outcome for a target whose write threw, on the profile the run asked for. */
export function failedInstall(paths: SetupHooksPaths, error: string, profile: HookProfile = 'full'): InstallOutcome {
  return {
    ok: false, settingsPath: paths.settingsPath, bridgeDest: paths.bridgeDest, bridgeSource: paths.bridgeSource,
    events: [], profile, bridgeCopied: false, pluginDetected: false, removedForPlugin: 0, warning: null, error,
  };
}

function installSummary(o: InstallOutcome): string {
  if (!o.ok) return `FAILED: ${o.error ?? 'unknown error'}`;
  return o.events.length ? `hooks installed (${o.events.length} events, ${o.profile})` : 'nothing to write';
}

/** An extra target's status: its outcome, or why it could not be read (an unreadable folder). */
export type TargetStatus = StatusOutcome | { ok: false; settingsPath: string; error: string };

const statusFailed = (o: TargetStatus): o is Extract<TargetStatus, { error: string }> => 'error' in o;

function statusSummary(o: TargetStatus): string {
  if (statusFailed(o)) return `FAILED: ${o.error}`;
  if (o.settingsCorrupted) return 'settings.json is not valid JSON';
  if (!o.settingsExists) return 'no settings.json';
  if (o.installedEvents.length === 0) return 'wmux hooks NOT installed';
  return `wmux hooks installed (${o.installedEvents.length} events, ${o.profile}${o.updateAvailable ? ', update available' : ''})`;
}

export async function handleSetupHooks(args: string[], jsonMode: boolean): Promise<void> {
  if (args.includes('--help') || args.includes('-h')) {
    process.stdout.write(HELP_TEXT);
    process.exit(0);
    return;
  }

  // `--wsl [<distro>]` is its own opt-in lane: it touches only that distro's
  // Claude settings and this instance's own ~/.wmux<suffix>/hooks, so it runs
  // before the shared-scripts notice, which does not apply to it.
  if (args.includes('--wsl')) {
    const { handleSetupHooksWsl } = await import('./setupHooksWsl');
    handleSetupHooksWsl(args, jsonMode);
    return;
  }

  const remove = args.includes('--remove');
  const status = args.includes('--status');
  if (remove && status) {
    console.error('--remove and --status are mutually exclusive.');
    process.exit(1);
    return;
  }

  // #2104 — explicit user action, so warn rather than skip. stderr in both
  // modes so --json consumers see it without polluting stdout.
  const isolatedNotice = status ? null : isolatedScriptsNotice();
  if (isolatedNotice) console.error(isolatedNotice);

  // #1904 — `--agent <flavour>` is its own opt-in lane: it touches only that
  // CLI's hook config and the shared bridge, never Claude/Codex/OpenCode.
  const agentIndex = args.indexOf('--agent');
  if (agentIndex !== -1) {
    await handleCompatAgentHooks(args, agentIndex, { remove, status }, jsonMode);
    return;
  }

  // #970 — profile selection. Omitting both keeps whatever profile is already
  // installed, so a refresh (or the in-app "install hooks" button) never
  // silently re-adds a gate the operator removed.
  const signalsOnly = args.includes('--signals-only');
  const withGate = args.includes('--with-gate');
  if (signalsOnly && withGate) {
    console.error('--signals-only and --with-gate are mutually exclusive.');
    process.exit(1);
    return;
  }
  // Rejected rather than ignored: `--status --signals-only` reads as "report
  // the signals-only profile", and silently reporting the installed one
  // instead would answer a question the user did not ask.
  if ((signalsOnly || withGate) && (remove || status)) {
    console.error('--signals-only and --with-gate apply to install only; drop --remove/--status.');
    process.exit(1);
    return;
  }
  const requestedProfile: HookProfile | undefined = signalsOnly
    ? 'signals-only'
    : withGate
      ? 'full'
      : undefined;

  // The Claude hooks' command form (install only): `--native-from <path>`
  // names a wmux-native build to copy (a checkout's target/release),
  // `--runtime node|native` records which form installs write, and
  // `--reprobe` runs the copy's self-test again.
  const valueOf = (flag: string): string | null | undefined => {
    const i = args.indexOf(flag);
    if (i === -1) return undefined;
    const value = args[i + 1];
    return value !== undefined && !value.startsWith('--') ? value : null;
  };
  const nativeFrom = valueOf('--native-from');
  const runtimeArg = valueOf('--runtime');
  const reprobe = args.includes('--reprobe');
  if (nativeFrom === null || (runtimeArg !== undefined && runtimeArg !== 'node' && runtimeArg !== 'native')) {
    console.error(nativeFrom === null ? '--native-from needs a path to a wmux-native build.' : '--runtime takes node or native.');
    process.exit(1);
    return;
  }
  if ((nativeFrom !== undefined || runtimeArg !== undefined || reprobe) && (remove || status)) {
    console.error('--native-from, --runtime and --reprobe apply to install only; drop --remove/--status.');
    process.exit(1);
    return;
  }
  const nativeFromError = nativeFrom ? nativeFromRefusal(nativeFrom) : null;
  if (nativeFromError) {
    console.error(nativeFromError);
    process.exit(1);
    return;
  }
  const values = new Set([nativeFrom, runtimeArg].filter((v): v is string => typeof v === 'string'));

  // Reject unknown arguments rather than silently falling through to a full
  // install — a typo like `--remov` must not WRITE hooks the user was trying
  // to delete.
  const known = new Set(['--remove', '--status', '--signals-only', '--with-gate', '--native-from', '--runtime', '--reprobe']);
  const unknown = args.filter((a, i) => !known.has(a) && !(values.has(a) && (args[i - 1] === '--native-from' || args[i - 1] === '--runtime')));
  if (unknown.length > 0) {
    console.error(`Unknown argument(s): ${unknown.join(', ')}. Run 'wmux setup-hooks --help' for usage.`);
    process.exit(1);
    return;
  }

  // Every Claude config folder a claude can run with: CLAUDE_CONFIG_DIR (or
  // ~/.claude), then each registered account. The first is the primary, whose
  // outcome keeps the historical top-level fields; `claudeTargets` lists all.
  const { targets, envRefused } = hookTargets({ action: remove ? 'remove' : status ? 'status' : 'install' });
  if (envRefused) console.error(`warning: ${envRefused}`);
  const [primary, ...others] = targets;
  const paths = primary.paths;

  // Preserve the historical --remove contract: it only edits Claude's
  // settings.json and never deletes shared scripts or another CLI's config.
  if (remove) {
    const outcome = removeHooks(paths);
    const rest = others.map((t) => contained(t, removeHooks, (error): RemoveOutcome => ({ ok: false, settingsPath: t.settingsPath, settingsExisted: true, removed: 0, error })));
    const ok = outcome.ok && rest.every((r) => r.outcome.ok);
    if (jsonMode) {
      console.log(JSON.stringify({ ...outcome, ok, claudeTargets: [{ target: primary, outcome }, ...rest].map(targetJson) }, null, 2));
    } else {
      printRemove(outcome, false);
      for (const r of rest) {
        printTargetLine(r.target, r.outcome.ok ? `removed ${r.outcome.removed} wmux hook group(s)` : `FAILED: ${r.outcome.error}`, !r.outcome.ok);
      }
    }
    if (!ok) process.exit(1);
    return;
  }

  const lifecycle = await import('../../shared/lifecycleIntegrations');
  const lifecyclePaths = lifecycle.resolveLifecycleIntegrationPaths(os.homedir(), __dirname);
  const terminalChatOptions = { configRoot: path.dirname(path.dirname(lifecyclePaths.opencode.destinationPath)), startDir: __dirname };

  if (status) {
    const claude = statusHooks(paths);
    const rest = others.map((t) => contained<TargetStatus>(t, statusHooks, (error) => ({ ok: false, settingsPath: t.settingsPath, error })));
    const integrations = lifecycle.statusLifecycleIntegrations(lifecyclePaths);
    // Preserve the legacy Claude-only root fields for scripts while exposing
    // the richer per-integration objects alongside them.
    const opencodeTerminalChat = openCodeTerminalChatIntegration(terminalChatOptions);
    const claudeTargets = [{ target: primary, outcome: claude }, ...rest].map(targetJson);
    const outcome = { ...claude, claude, claudeTargets, ...integrations, opencodeTerminalChat };
    if (jsonMode) {
      console.log(JSON.stringify(outcome, null, 2));
    } else {
      printStatus(claude, false);
      for (const r of rest) printTargetLine(r.target, statusSummary(r.outcome), statusFailed(r.outcome) || r.outcome.settingsCorrupted);
      printAssetStatus('codex bridge', integrations.codexBridge);
      if (!integrations.codexNotify.configExists) {
        console.log(`codex notify: Codex config not found (${integrations.codexNotify.configPath})`);
      } else if (integrations.codexNotify.state === 'wmux') {
        console.log(`codex notify: registered → ${integrations.codexNotify.path}`);
      } else if (integrations.codexNotify.state === 'stale') {
        console.warn(
          `codex notify: STALE (${integrations.codexNotify.path ?? integrations.codexNotify.configPath}); ` +
          're-run `wmux setup-hooks`',
        );
      } else if (integrations.codexNotify.state === 'foreign') {
        console.warn(`codex notify: CONFLICT in ${integrations.codexNotify.configPath}; foreign notify left untouched`);
      } else if (integrations.codexNotify.state === 'malformed') {
        console.warn(`codex notify: MALFORMED config left untouched (${integrations.codexNotify.configPath})`);
      } else {
        console.log(`codex notify: NOT registered (${integrations.codexNotify.configPath})`);
      }
      printAssetStatus('opencode plugin', integrations.opencodePlugin);
      console.log(`opencode terminal chat: ${opencodeTerminalChat.state} (${opencodeTerminalChat.configPath})`);
      printAssetStatus('codex hooks bridge', integrations.codexHooksBridge);
      printCodexHooksStatus(integrations.codexHooks);
    }
    // Keep the existing scripted contract: status is non-zero only when a
    // Claude settings file is corrupt or could not be read, not merely because
    // an optional CLI is absent or a user-owned integration occupies its slot.
    // Every Claude folder counts, as it does for install and remove.
    if (claude.settingsCorrupted || rest.some((r) => statusFailed(r.outcome) || r.outcome.settingsCorrupted)) process.exit(1);
    return;
  }

  // The runtime is shared with the installed wmux: an isolated instance or a
  // CLI that is not an installed app's (a checkout) leaves it alone.
  const suffixed = dataSuffix() !== '';
  if (runtimeArg) {
    const ignored = applyRuntimeFlag(paths, runtimeArg as ClaudeHookRuntime, suffixed);
    if (ignored) console.error(ignored);
  }
  if (nativeFrom && suffixed) console.error('warning: --native-from ignored: an isolated instance writes the node form only');

  // Run each integration independently so a corrupt Claude settings file does
  // not prevent safe Codex/OpenCode installation (and vice versa). Each Claude
  // folder is its own target too: a corrupt account file stops only itself.
  // One wmux-claude-hook copy, prepared once, serves every folder.
  const [first, ...rest] = await installHookTargetsWithNative(targets, requestedProfile, {
    nativeFrom: nativeFrom ? path.resolve(nativeFrom) : undefined,
    reprobe,
    suffixed,
  });
  const claude = first.outcome;
  const codexVersionOutput = await probeCodexVersion();
  const integrations = lifecycle.installLifecycleIntegrations(lifecyclePaths, { codexVersionOutput });
  const opencodeTerminalChat = openCodeTerminalChatIntegration({ ...terminalChatOptions, install: true });
  const outcome = {
    ...claude,
    ...integrations,
    opencodeTerminalChat,
    ok: claude.ok && rest.every((r) => r.outcome.ok) && integrations.ok,
    claude,
    claudeTargets: [{ target: primary, outcome: claude }, ...rest].map(targetJson),
  };
  if (jsonMode) {
    console.log(JSON.stringify(outcome, null, 2));
  } else {
    printInstall(claude, false);
    for (const r of rest) printTargetLine(r.target, installSummary(r.outcome), !r.outcome.ok);
    printAssetInstall('codex bridge', integrations.codexBridge);
    if (!integrations.codexNotify) {
      console.warn('codex notify: not registered because the bridge could not be installed safely');
    } else if (integrations.codexNotify.skipped === 'absent') {
      console.log(`codex notify: Codex config not found (${integrations.codexNotify.configPath})`);
    } else if (integrations.codexNotify.skipped === 'foreign') {
      console.warn(`codex notify: CONFLICT in ${integrations.codexNotify.configPath}; foreign notify left untouched`);
    } else if (integrations.codexNotify.skipped === 'malformed') {
      console.warn(`codex notify: malformed config left untouched (${integrations.codexNotify.configPath})`);
    } else if (integrations.codexNotify.wrote) {
      console.log(`codex notify: registered in ${integrations.codexNotify.configPath}`);
    } else {
      console.log(`codex notify: already registered in ${integrations.codexNotify.configPath}`);
    }
    if (integrations.codexNative.selfTestTimedOut) console.warn(`codex native copy: ${integrations.codexNative.reason}`);
    else if (integrations.codexNative.runtimeNode) console.log(`codex entries: ${integrations.codexNative.reason}`);
    printAssetInstall('opencode plugin', integrations.opencodePlugin);
    console.log(`opencode terminal chat: ${opencodeTerminalChat.state}`);
    if (opencodeTerminalChat.state === 'manual-config') console.log(`Add ${opencodeTerminalChat.pluginUrl} to the plugin array in ${opencodeTerminalChat.configPath} (or tui.jsonc).`);
    if (opencodeTerminalChat.state === 'current') console.log('Restart existing OpenCode terminals to enable the same-session Chat view.');
    if (integrations.opencodePlugin.action !== 'none') {
      console.log('Restart existing OpenCode sessions so they load the wmux plugin.');
    }
    printAssetInstall('codex hooks bridge', integrations.codexHooksBridge);
    printCodexHooksInstall(integrations);
  }
  if (!outcome.ok) process.exit(1);
}
