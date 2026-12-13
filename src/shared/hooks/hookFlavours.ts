// Claude-compatible hook flavours: one table for every agent CLI whose hooks
// follow Claude Code's contract (a command per event, event JSON on stdin,
// neutral = exit 0 with no output).
//
// A FLAVOUR is a hook dialect: where the CLI keeps its hook config, what it
// calls each lifecycle event, and where its payload keeps the session id and
// cwd. One shared bridge (integrations/shared/bin/wmux-hooks-bridge.mjs, run as
// `node <bridge> <flavour> [<Event>]`) turns any flavour's events into the
// canonical AgentSignal envelope and sends it over the existing `hooks.signal`
// RPC, so the daemon's kind-based dispatch and its hook > process > screen
// identity precedence (src/daemon/canonicalAgent.ts) apply unchanged. Adding a
// Claude-compatible agent is a row here plus its mirror in the bridge.
//
// What the kinds mean for the pane, as the daemon already derives them:
//   agent.session_start      → idle, before the first turn (fresh `source`)
//   agent.user_prompt_submit → working (turn start)
//   agent.awaiting_input     → waiting on a human (approval prompts only)
//   agent.stop               → done / idle (turn end)
//
// Lockstep: the runtime half of every row (agent, events, field paths) is
// mirrored by FLAVOURS in the bridge, which cannot import from src/, and by
// core/wmux-native/flavours.json, the table of its native twin.
// hookFlavours.lockstep.test.ts fails on any drift, and on an installer that
// would register an event the bridge drops (a process spawn for nothing).
//
// Sources: each row names the public documentation it was built from and
// whether it has been measured against a live CLI. A `docs` row is a promise
// read off a page, not an observed behaviour — say so wherever it surfaces.

import { agentHooksFlavour, type AgentHooksFlavour, type AgentSlug } from '../agentIdentity';
import type { AgentSignalKind } from './signal-types';

/** Every flavour the shared bridge serves. A subset of the registry's
 *  `AgentHooksFlavour`, which also names the bespoke bridges. */
export type CompatHookFlavourId = Extract<AgentHooksFlavour, 'kiro' | 'copilot' | 'gemini' | 'qwen' | 'omp' | 'jcode' | 'grok'>;

/** One dialect event → one wmux signal kind, optionally only when a payload
 *  field equals a value. */
export interface CompatHookEventRule {
  readonly kind: AgentSignalKind;
  readonly when?: { readonly field: string; readonly equals: string };
}

/**
 * How wmux's hook entry gets into the CLI's config.
 *
 * `owned-file`: the CLI loads every file in a directory, so wmux writes a file
 * of its own there. Install is create-or-refresh, uninstall is delete, and a
 * user's settings are never parsed or rewritten. Ownership is proved by the
 * content (every entry runs the shared bridge), never by the file name alone.
 *
 * `owned-module`: the CLI runs no hook commands at all; it imports every
 * module in a directory. wmux copies its own module (shipped beside the
 * bridge) there, and that module runs the shared bridge per lifecycle event.
 * Install is create-or-refresh, uninstall is delete. Ownership is the
 * module's first-line marker; current means byte-equal to the shipped copy.
 *
 * `settings-hooks-key`: the hooks live under a `hooks` key in a settings file
 * the user also edits. Install would have to merge leaf by leaf, owned by the
 * bridge basename in the command, like `wmux setup-hooks` does for Claude
 * Code. Recorded as data; not wired to an installer yet.
 */
export type CompatHookInstall =
  | {
    readonly strategy: 'owned-file';
    /** The CLI's config directory, as path segments under the user's home
     *  directory (same on every OS). */
    readonly configDir: readonly string[];
    /** An env var that, when set to a non-blank path, replaces `configDir`
     *  entirely (Copilot's COPILOT_HOME), or null. */
    readonly configDirEnv: string | null;
    /** wmux's own file, as path segments under the config directory. */
    readonly file: readonly string[];
    /** Events written to the file. Must be events the bridge maps. */
    readonly register: readonly string[];
    /** `exec`: spawned with an argv and no shell (works under any host shell). */
    readonly commandForm: 'exec';
    /** Per-hook timeout the CLI enforces, in seconds. The bridge caps itself at 2s. */
    readonly timeoutSec: number;
  }
  | {
    readonly strategy: 'owned-module';
    /** As for `owned-file`. */
    readonly configDir: readonly string[];
    readonly configDirEnv: string | null;
    /** wmux's module, as path segments under the config directory. */
    readonly file: readonly string[];
    /** Events the module subscribes to. Must be events the bridge maps. */
    readonly register: readonly string[];
    /** Basename of the shipped module (dist/cli-bundle, or resources). */
    readonly moduleBasename: string;
    /** Path of the module in a source checkout, from the repo root. */
    readonly moduleSource: readonly string[];
    /** First-line marker of the module: the ownership proof. */
    readonly marker: string;
  }
  | {
    /** `toml-hooks`: a `[hooks]` table in the CLI's own TOML config, each key
     *  a command string or an array (jcode). wmux copies its entry point
     *  beside the shared bridge and adds one command per event next to the
     *  user's, by line-level edits that keep comments
     *  (src/shared/hooks/tomlHookEntries.ts); a file it cannot edit that way is
     *  left alone and the lines to add are printed instead. */
    readonly strategy: 'toml-hooks';
    readonly configDir: readonly string[];
    readonly configDirEnv: string | null;
    /** The TOML file, as path segments under the config directory. */
    readonly file: readonly string[];
    /** Event keys given wmux's command. Must be events the bridge maps. */
    readonly register: readonly string[];
    /** Basename of the shipped entry point, copied beside the shared bridge. */
    readonly entryBasename: string;
    /** Path of the entry point in a source checkout, from the repo root. */
    readonly entrySource: readonly string[];
    /** First-line marker of the entry point. */
    readonly marker: string;
  }
  | {
    /** `owned-groups-file`: like `owned-file`, a file of wmux's own in a
     *  directory the CLI loads every `*.json` of, but in Claude Code's shape:
     *  `{"hooks": {"<Event>": [{"hooks": [{"type": "command", "command",
     *  "timeout"}]}]}}`, the command a shell line (compatHookShellCommand).
     *  Install is create-or-refresh, uninstall is delete; a file whose every
     *  command is not the shared bridge for this flavour is foreign and left
     *  alone. */
    readonly strategy: 'owned-groups-file';
    readonly configDir: readonly string[];
    readonly configDirEnv: string | null;
    readonly file: readonly string[];
    readonly register: readonly string[];
    readonly commandForm: 'shell';
    readonly timeoutSec: number;
  }
  | {
    /** The CLI reads hooks only from the `hooks` key of its user settings
     *  file, so wmux merges one group per event there, each leaf named
     *  `wmux` and running the shared bridge (compatHookInstall.ts). The
     *  user's other keys and hooks stay; a file wmux cannot parse as plain
     *  JSON is left alone and the entries to add are printed instead. */
    readonly strategy: 'settings-hooks-key';
    readonly configDir: readonly string[];
    readonly configDirEnv: string | null;
    /** The settings file, as path segments under the config directory. */
    readonly file: readonly string[];
    readonly register: readonly string[];
    /** A command line run by the CLI's shell (PowerShell on Windows): see
     *  compatHookShellCommand. */
    readonly commandForm: 'shell';
    /** The hook timeout, in the CLI's own unit. */
    readonly timeout: number;
    /** Whether `wmux setup-hooks --agent` offers it. */
    readonly wired: boolean;
    /** Keys inside `hooks` that are settings, not events (Gemini CLI's
     *  pre-0.26 `enabled` / `disabled` / `notifications`). Kept as they are. */
    readonly nonEventKeys: readonly string[];
    /** Settings paths whose value `false` turns the CLI's hooks off. Status
     *  reports it; wmux never flips one. */
    readonly offSwitches: readonly (readonly string[])[];
    /** Whether install may create the settings file when its directory does
     *  not exist yet. */
    readonly createIfMissing: boolean;
  };

export interface CompatHookFlavour {
  readonly id: CompatHookFlavourId;
  /** The registry slug the signals are about. */
  readonly agent: AgentSlug;
  /** Public documentation the row was built from. */
  readonly docs: readonly string[];
  /** `live`: measured against a running CLI. `docs`: read off the docs only. */
  readonly verified: 'live' | 'docs';
  /** Dialect event name → wmux kind. Mirrored by the bridge. */
  readonly events: Readonly<Record<string, CompatHookEventRule>>;
  /** Payload fields holding the session id, first non-empty wins. Mirrored. */
  readonly sessionIdFields: readonly string[];
  /** Payload fields holding the cwd, first non-empty wins. Mirrored. */
  readonly cwdFields: readonly string[];
  /** Payload field holding a SessionStart `source`, or null. Mirrored. */
  readonly sourceField: string | null;
  /** Config locations the CLI documents, for operators and future installers. */
  readonly configLocations: readonly string[];
  /** How wmux installs its entry, or null when installation stays manual. */
  readonly install: CompatHookInstall | null;
  /** Which CLI versions load the installed hooks, said by `setup-hooks
   *  --status`, when that is worth knowing. */
  readonly versionNote?: string;
}

/** Basename of the shared bridge, in the bundle and under ~/.wmux/hooks/. */
export const SHARED_HOOKS_BRIDGE_BASENAME = 'wmux-hooks-bridge.mjs';

/** First-line marker of the shared bridge source. */
export const SHARED_HOOKS_BRIDGE_MARKER = 'wmux-managed: shared-hooks-bridge';

/** File name of the native bridge (core/wmux-native), staged by
 *  scripts/build-native-hooks.mjs and shipped as resources/native-hooks/. */
export function nativeHooksBasename(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? 'wmux-native.exe' : 'wmux-native';
}

/** Text the native binary carries (core/wmux-native/src/main.rs MARKER), so an
 *  installed copy is recognised as wmux's own. */
export const NATIVE_HOOKS_MARKER = 'wmux-managed: native-hooks';

export const COMPAT_HOOK_FLAVOURS: Readonly<Record<CompatHookFlavourId, CompatHookFlavour>> = {
  kiro: {
    id: 'kiro',
    agent: 'kiro',
    docs: ['https://kiro.dev/docs/cli/2x-reference/#hooks'],
    // kiro-cli 2.15.1, 2026-08-16: stop + agentSpawn fire with
    // {hook_event_name, cwd}; no session id exists in any payload.
    verified: 'live',
    events: {
      stop: { kind: 'agent.stop' },
      agentSpawn: { kind: 'agent.session_start' },
    },
    sessionIdFields: [],
    cwdFields: ['cwd'],
    sourceField: null,
    configLocations: ['~/.kiro/agents/<name>.json (hooks inside an agent config)'],
    // Deliberately manual: integrations/kiro/README.md holds automatic
    // installation back until the end-to-end path is verified with an account.
    install: null,
  },
  copilot: {
    id: 'copilot',
    agent: 'copilot',
    docs: [
      'https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-hooks-reference',
      'https://docs.github.com/en/copilot/concepts/agents/hooks',
      'https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-config-dir-reference',
    ],
    // Copilot CLI 1.0.93 on Windows, 2026-10-08 (#1912): loaded
    // ~/.copilot/hooks/wmux.json and fired SessionStart, UserPromptSubmit,
    // PermissionRequest and Stop with session_id and cwd, as documented.
    // An Esc-cancelled permission prompt fires no hook at all (#1918).
    verified: 'live',
    // PascalCase names are the documented Claude-compatible mode; the docs say
    // it switches payload fields to snake_case (session_id, cwd).
    events: {
      SessionStart: { kind: 'agent.session_start' },
      UserPromptSubmit: { kind: 'agent.user_prompt_submit' },
      Stop: { kind: 'agent.stop' },
      PermissionRequest: { kind: 'agent.awaiting_input' },
    },
    sessionIdFields: ['session_id', 'sessionId'],
    cwdFields: ['cwd'],
    sourceField: 'source',
    configLocations: [
      '~/.copilot/hooks/*.json (user; %USERPROFILE%\\.copilot\\hooks on Windows; $COPILOT_HOME/hooks when COPILOT_HOME is set)',
      '~/.copilot/settings.json `hooks` (user)',
      '.github/hooks/*.json, .github/copilot/settings.json `hooks` (repository)',
    ],
    install: {
      strategy: 'owned-file',
      // "If COPILOT_HOME is set, it is $COPILOT_HOME/hooks/" (cli-hooks-reference);
      // COPILOT_HOME replaces the whole ~/.copilot path (cli-config-dir-reference).
      configDir: ['.copilot'],
      configDirEnv: 'COPILOT_HOME',
      file: ['hooks', 'wmux.json'],
      register: ['SessionStart', 'UserPromptSubmit', 'Stop', 'PermissionRequest'],
      // `exec` + `args` is spawned without a shell, so the same entry runs on
      // Windows whether the host would have used PowerShell or bash (#1882).
      commandForm: 'exec',
      timeoutSec: 5,
    },
  },
  gemini: {
    id: 'gemini',
    agent: 'gemini',
    docs: [
      'https://geminicli.com/docs/hooks/',
      'https://geminicli.com/docs/hooks/reference/',
    ],
    verified: 'docs',
    events: {
      SessionStart: { kind: 'agent.session_start' },
      BeforeAgent: { kind: 'agent.user_prompt_submit' },
      AfterAgent: { kind: 'agent.stop' },
      Notification: { kind: 'agent.awaiting_input', when: { field: 'notification_type', equals: 'ToolPermission' } },
      SessionEnd: { kind: 'agent.session_end' },
    },
    sessionIdFields: ['session_id'],
    cwdFields: ['cwd'],
    sourceField: 'source',
    configLocations: [
      '~/.gemini/settings.json `hooks` (user)',
      '.gemini/settings.json `hooks` (project; fingerprinted, untrusted until approved)',
      '/etc/gemini-cli/settings.json `hooks` (system)',
    ],
    install: {
      strategy: 'settings-hooks-key',
      configDir: ['.gemini'],
      configDirEnv: null,
      file: ['settings.json'],
      register: ['SessionStart', 'BeforeAgent', 'AfterAgent', 'Notification', 'SessionEnd'],
      commandForm: 'shell',
      // Milliseconds (hooks reference: `timeout`, default 60000).
      timeout: 5000,
      wired: true,
      // packages/core/src/hooks/types.ts HOOKS_CONFIG_FIELDS: before 0.26 the
      // hooks switch lived inside `hooks` itself.
      nonEventKeys: ['enabled', 'disabled', 'notifications'],
      // settingsSchema.ts: `hooksConfig.enabled` (default true since 0.26.0);
      // 0.25 and older read `hooks.enabled` (default false).
      offSwitches: [['hooksConfig', 'enabled'], ['hooks', 'enabled']],
      // No ~/.gemini means Gemini CLI never ran here (the MCP row does not
      // create the file either).
      createIfMissing: false,
    },
  },
  qwen: {
    id: 'qwen',
    agent: 'qwen',
    docs: [
      'https://github.com/QwenLM/qwen-code/blob/main/docs/users/features/hooks.md',
    ],
    verified: 'docs',
    events: {
      SessionStart: { kind: 'agent.session_start' },
      UserPromptSubmit: { kind: 'agent.user_prompt_submit' },
      Stop: { kind: 'agent.stop' },
      StopFailure: { kind: 'agent.stop_failure' },
      PermissionRequest: { kind: 'agent.awaiting_input' },
    },
    sessionIdFields: ['session_id'],
    cwdFields: ['cwd'],
    sourceField: 'source',
    configLocations: [
      '~/.qwen/settings.json `hooks` (user)',
      '.qwen/settings.json `hooks` (project)',
    ],
    install: {
      strategy: 'settings-hooks-key',
      // hooks.md: user hooks in ~/.qwen/settings.json, which "load regardless
      // of folder trust"; project ones need approval.
      configDir: ['.qwen'],
      configDirEnv: null,
      file: ['settings.json'],
      register: ['SessionStart', 'UserPromptSubmit', 'Stop', 'StopFailure', 'PermissionRequest'],
      commandForm: 'shell',
      // Seconds ("`timeout` is in seconds for command ... hooks", default 60).
      timeout: 5,
      wired: true,
      nonEventKeys: [],
      offSwitches: [],
      createIfMissing: true,
    },
  },
  omp: {
    id: 'omp',
    agent: 'omp',
    docs: [
      'https://omp.sh/docs/hooks',
      // The extension API the module is written against: ExtensionAPI.on(),
      // ExtensionContext (cwd, sessionManager, agent) and the event types.
      'https://github.com/can1357/oh-my-pi (@oh-my-pi/pi-coding-agent 19.2.1: src/extensibility/extensions/types.ts, src/extensibility/shared-events.ts)',
    ],
    // omp 19.2.1 on macOS, 2026-11-26 (#3276), `omp -p` under a throwaway
    // HOME: the module loaded and session_start, before_agent_start, agent_end
    // and session_shutdown reached hooks.signal with the pane's WMUX_PTY_ID.
    // The approval events were not exercised.
    verified: 'live',
    // omp's own event names. The module passes the name in argv and writes
    // only {session_id, cwd} on stdin; nothing else of omp's events leaves it.
    events: {
      session_start: { kind: 'agent.session_start' },
      before_agent_start: { kind: 'agent.user_prompt_submit' },
      agent_end: { kind: 'agent.stop' },
      tool_approval_requested: { kind: 'agent.awaiting_input' },
      // Approved or denied at the terminal: the waiting card goes.
      tool_approval_resolved: { kind: 'agent.input_answered' },
      session_shutdown: { kind: 'agent.session_end' },
    },
    sessionIdFields: ['session_id'],
    cwdFields: ['cwd'],
    sourceField: null,
    configLocations: [
      '~/.omp/agent/extensions/*.{ts,js} (user; $PI_CODING_AGENT_DIR/extensions when PI_CODING_AGENT_DIR is set)',
      '.omp/extensions/ (project)',
    ],
    install: {
      strategy: 'owned-module',
      // pi-utils dirs.ts: PI_CODING_AGENT_DIR overrides the agent directory.
      configDir: ['.omp', 'agent'],
      configDirEnv: 'PI_CODING_AGENT_DIR',
      file: ['extensions', 'wmux.js'],
      register: ['session_start', 'before_agent_start', 'agent_end', 'tool_approval_requested', 'tool_approval_resolved', 'session_shutdown'],
      moduleBasename: 'wmux-omp-extension.js',
      moduleSource: ['integrations', 'omp', 'extensions', 'wmux.js'],
      marker: 'wmux-managed: omp-extension',
    },
  },
  jcode: {
    id: 'jcode',
    agent: 'jcode',
    docs: ['https://github.com/1jehuang/jcode/blob/master/docs/HOOKS.md'],
    verified: 'docs',
    // jcode's observer events. It passes JCODE_HOOK_* variables, not JSON on
    // stdin; integrations/jcode/bin/wmux-jcode-bridge.mjs builds the payload
    // and maps `JCODE_HOOK_SOURCE` create to startup and resume to resume
    // (any other start, such as attach, sends nothing). jcode has no approval
    // event yet, so awaiting_input stays with the screen.
    events: {
      session_start: { kind: 'agent.session_start' },
      turn_start: { kind: 'agent.user_prompt_submit' },
      turn_end: { kind: 'agent.stop' },
      session_end: { kind: 'agent.session_end' },
    },
    sessionIdFields: ['session_id'],
    cwdFields: ['cwd'],
    sourceField: 'source',
    configLocations: [
      '~/.jcode/config.toml `[hooks]` (user; a command string or an array per event)',
      'JCODE_HOOK_TURN_START and the other JCODE_HOOK_<EVENT> variables (override the config)',
    ],
    install: {
      strategy: 'toml-hooks',
      // jcode-base config.rs: "loaded from ~/.jcode/config.toml (or
      // $JCODE_HOME/config.toml)".
      configDir: ['.jcode'],
      configDirEnv: 'JCODE_HOME',
      file: ['config.toml'],
      register: ['session_start', 'turn_start', 'turn_end', 'session_end'],
      entryBasename: 'wmux-jcode-bridge.mjs',
      entrySource: ['integrations', 'jcode', 'bin', 'wmux-jcode-bridge.mjs'],
      marker: 'wmux-managed: jcode-hooks-bridge',
    },
  },
  grok: {
    id: 'grok',
    agent: 'grok',
    docs: [
      'https://docs.grok.com/build/features/hooks',
      // xai-org/grok-build at 2bdd1d6: crates/codegen/xai-grok-hooks/src/
      // event.rs (events, payload), discovery.rs and config.rs (files),
      // runner/command.rs (how a command runs).
      'https://github.com/xai-org/grok-build',
    ],
    verified: 'docs',
    // PascalCase keys (the Claude names; Grok's own aliases also load). The
    // payload is camelCase (`sessionId`, `notificationType`); from 1.0.12 it
    // also carries Claude's snake_case aliases (`session_id`), so both are read.
    events: {
      SessionStart: { kind: 'agent.session_start' },
      UserPromptSubmit: { kind: 'agent.user_prompt_submit' },
      Stop: { kind: 'agent.stop' },
      StopFailure: { kind: 'agent.stop_failure' },
      // A turn cancelled with Esc (1.0.3 and later). Settles the pane as done.
      StopCancelled: { kind: 'agent.stop' },
      // dispatch_permission_prompt_notification (acp_session_impl/updates.rs).
      Notification: { kind: 'agent.awaiting_input', when: { field: 'notificationType', equals: 'permission_prompt' } },
      SessionEnd: { kind: 'agent.session_end' },
    },
    sessionIdFields: ['session_id', 'sessionId'],
    cwdFields: ['cwd'],
    sourceField: 'source',
    configLocations: [
      '~/.grok/hooks/*.json (user; $GROK_HOME/hooks when GROK_HOME is set)',
      '<project>/.grok/hooks/*.json (project; needs /hooks-trust)',
      '~/.claude/settings.json and ~/.cursor/hooks.json `hooks` (read as well)',
    ],
    install: {
      strategy: 'owned-groups-file',
      // xai-dirs: `$GROK_HOME` verbatim when non-empty, else ~/.grok.
      configDir: ['.grok'],
      configDirEnv: 'GROK_HOME',
      file: ['hooks', 'wmux.json'],
      register: ['SessionStart', 'UserPromptSubmit', 'Stop', 'StopFailure', 'StopCancelled', 'Notification', 'SessionEnd'],
      // A command with a space runs through `sh -c` (Windows: Grok's own
      // shell pick), so the shell form compatHookShellCommand writes.
      commandForm: 'shell',
      timeoutSec: 5,
    },
    versionNote: 'hooks load on grok 1.0.0+; an Esc-cancelled turn reports done only on 1.0.3+',
  },
};

export const COMPAT_HOOK_FLAVOUR_IDS: readonly CompatHookFlavourId[] =
  Object.keys(COMPAT_HOOK_FLAVOURS) as CompatHookFlavourId[];

/** Narrow an untrusted string (a CLI flag) to a flavour id. */
export function isCompatHookFlavourId(value: unknown): value is CompatHookFlavourId {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(COMPAT_HOOK_FLAVOURS, value);
}

/** The shared-bridge flavour serving an agent, or undefined (a bespoke bridge,
 *  or no hooks at all). Read from the agent's registry row (`hooks`). */
export function compatHookFlavourForAgent(agent: AgentSlug): CompatHookFlavourId | undefined {
  const flavour = agentHooksFlavour(agent);
  return isCompatHookFlavourId(flavour) ? flavour : undefined;
}

/**
 * Characters that would be interpreted by a host shell inside a double-quoted
 * path: `"` ends the quote, `$` and the backtick expand in PowerShell and
 * POSIX shells, `%` expands in cmd. A `shell`-form command is only built for a
 * path free of them; an `exec`-form entry has no such constraint.
 */
const SHELL_UNSAFE_PATH = /["$`%\r\n]/;

/**
 * The command line for a `shell`-form flavour. A bare `node` leads: PowerShell
 * reads a line that STARTS with a quoted token as a string expression and fails
 * to run it (#1882), while `node "<path>" args` parses the same way in
 * PowerShell, cmd and POSIX shells. Returns null for a path that no single
 * quoting survives in all three.
 */
export function compatHookShellCommand(bridgePath: string, flavour: CompatHookFlavourId, event: string): string | null {
  if (SHELL_UNSAFE_PATH.test(bridgePath)) return null;
  return `node "${bridgePath}" ${flavour} ${event}`;
}

/** The exec-form argv for a flavour: `node <bridge> <flavour> <event>`. */
export function compatHookExecArgs(bridgePath: string, flavour: CompatHookFlavourId, event: string): string[] {
  return [bridgePath, flavour, event];
}
