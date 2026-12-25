// Single source of truth for agent identity: the slug, its display name, the
// two lookups between them, and each agent's declared capabilities.
//
// Why this file exists
// --------------------
// The eight agent slugs used to be written out by hand in SEVEN places, and the
// slug<->display maps in two more, each carrying a comment telling the next
// person to keep the others in lock-step. That is exactly as reliable as it
// sounds: `src/renderer/channels/agentCandidateSeed.ts` shipped with SEVEN of
// the eight (`openclaude` missing) and nothing caught it, because
// `] satisfies AgentSlug[]` rejects EXTRA members but never OMISSIONS.
//
// The duplication used to have a stated reason -- "src/shared is the only
// directory the daemon's tsconfig includes, importing from main/ would invert
// the layering". Only the first half is true. `src/daemon/DaemonPTYBridge.ts`
// already imports `AgentDetector` straight out of `src/main/pty/`, so
// `rootDir: src` was never the constraint; only `integrations/` is genuinely
// out of reach. Putting the table here satisfies every consumer -- main,
// daemon, preload and renderer all import `src/shared` -- with no layering
// inversion and no second place to forget.
//
// This module imports NOTHING, deliberately: every layer depends on it, so a
// dependency here would be a cycle waiting to happen. For the same reason a row
// holds data only, never functions.
//
// Adding an agent
// ---------------
// Add one row below. For an agent wmux only LAUNCHES (no hooks, chat or resume)
// that is the whole change: the union type, the runtime set, both lookups, the
// hook-envelope allowlist, the resume-binding allowlist, the channel-candidate
// allowlist, the role-binding launcher set and every capability table named on
// `AgentIdentityRow` derive from this array.
//
// Each optional field on a row is a declared capability (#1904). A consumer
// that varies per agent reads the field instead of comparing the slug, so a new
// row that sets the field gets the behaviour, and a row without it is treated
// the way an unknown slug always was. `agentSlugBranches.guard.test.ts` keeps
// new `slug === '<literal>'` branches from appearing outside the files that
// already have them.
//
// A row is NOT sufficient to make wmux *detect* the agent on screen -- that
// needs a profile in `src/main/pty/AgentDetector.ts`, whose patterns must be
// captured from a live TUI rather than guessed (see the header there); `detect`
// records that one exists. Nor does it wire hook signals; those need a bridge
// under `integrations/`, which lives outside this build and stays hand-written
// (`hooks` names the dialect an agent's hooks speak).

/**
 * The hook DIALECT an agent speaks: its hook config file, event names and
 * payload shape -- not which bridge script reads them (several dialects can
 * share one bridge). Absent on a row means wmux knows no hook dialect for the
 * agent, and its status comes from the screen only. The shared hook path
 * (`src/shared/hooks/hookFlavours.ts`, #1904 item 2) serves a subset of these.
 */
export type AgentHooksFlavour = 'claude' | 'openclaude' | 'codex' | 'opencode' | 'kiro' | 'gemini' | 'copilot' | 'qwen' | 'omp' | 'jcode' | 'grok';

/**
 * The family of terminal dialogs an agent draws: Claude Code's permission
 * dialog and its AskUserQuestion select, whose keystrokes wmux can type.
 * openclaude is a Claude Code fork and draws the same ones.
 */
export type AgentDialogFamily = 'claude';

/**
 * How wmux keeps several logins of an agent apart. `account-store`: the shared
 * account store (`src/main/account/accountStore.ts`, its `Vendor` union).
 * `agy-service`: Antigravity's own account service.
 */
export type AgentAccountsKind = 'account-store' | 'agy-service';

/** Where wmux writes its MCP server into an agent CLI's own config. */
export interface AgentMcpTargetSpec {
  /** Config file syntax; picks the `configIO` adapter. */
  readonly format: 'json' | 'toml';
  /** Path segments under the user's home directory, joined with `path.join`. */
  readonly configPath: readonly string[];
  /** See `McpTarget.createIfMissing` (src/shared/mcpTargets.ts). */
  readonly createIfMissing: boolean;
  /** See `McpTarget.savesUnderLock`. */
  readonly savesUnderLock?: boolean;
  /** See `McpTarget.verified`. */
  readonly verified: boolean;
  /** See `McpTarget.autoRegister`. */
  readonly autoRegister: boolean;
}

/** Session resume grammar as data. `{id}` in `exact` stands for the session id. */
export type AgentResumeSpec = AgentResumeSpecBase & (
  | { readonly idFormat: 'uuid'; readonly exact: string }
  /** wmux binds no id for this agent (it names its own sessions, with no
   *  launch flag to set one): there is no exact form, so a stored id is never
   *  offered or typed, and only the picker is. */
  | { readonly idFormat: 'picker-only'; readonly exact?: never; readonly pin?: never }
);

interface AgentResumeSpecBase {
  /** Inserted after the launcher to open the agent's own session picker, which
   *  lists the folder's conversations and lets the user choose. Typed by the
   *  resume pill, chip and Deck when no exact session is bound. There is no
   *  "latest in this folder" form: several panes can share a folder, and a
   *  guess would reopen the same conversation in each (#1946). */
  readonly picker: string;
  /** The launch flag that names a NEW session's id up front (Claude
   *  `--session-id <id>`), when the agent has one. wmux pins fresh launches
   *  with it, and drops it from a relaunch: the id may already be in use. */
  readonly pin?: string;
}

/** What the file-transcript chat route (nativeChatBridge) can do for an agent. */
export interface AgentTerminalChatSpec {
  readonly send?: true;
  readonly cancel?: true;
  readonly images?: true;
  /** The agent's own composer takes a prompt typed mid-turn into the running
   *  turn (Claude queues it for the next tool boundary, Codex steers the turn
   *  with it), so a queued phone message can also be steered into that turn. */
  readonly queue?: true;
}

/** Another documented install line for one platform ({@link AgentSetupSpec}). */
export interface AgentInstallAlternative {
  readonly platform: 'posix' | 'win32';
  readonly via: 'winget' | 'npm' | 'pnpm' | 'brew';
  readonly command: string;
  readonly requires: readonly string[];
  readonly source: string;
}

/**
 * How the first-run "Agent ready" card finds, checks and signs in an agent
 * (src/main/firstRun/AgentSetupDetector.ts, resolveClaudeExecutable
 * `agentCandidates`). Paths are segments, joined per platform.
 */
export interface AgentSetupSpec {
  /** Executable name searched for on PATH and in the install folders. */
  readonly binary: string;
  /** Where the agent's own native installer puts it. `home` = the user's home
   *  folder; otherwise the environment variable naming the base folder. */
  readonly native: {
    readonly posix: readonly string[];
    readonly win32: { readonly root: 'home' | 'LOCALAPPDATA'; readonly path: readonly string[] };
  };
  /** The npm package (scope and name segments) and, on Windows, its
   *  spawnable entrypoints (the `.cmd` shim npm puts on PATH is not). Absent
   *  for an agent whose vendor documents no npm install. */
  readonly npm?: {
    readonly package: readonly string[];
    readonly winEntries: readonly (readonly string[])[];
    /** Also look for the package next to a `<binary>.cmd` shim in any PATH
     *  folder (a custom npm prefix). */
    readonly besideShim?: true;
  };
  /**
   * The documented status subcommand that says whether the agent is signed in.
   * `json-logged-in`: JSON with a `loggedIn` boolean that agrees with the exit
   * code (0 / 1). `exit-code`: 0 is signed in, 1 with `signedOutText` in the
   * output is signed out. `none`: the vendor documents no such subcommand
   * (the agent signs in on its own first run and keeps the result in its own
   * store), so wmux does not check it; the card says so. `accountEnv` names the
   * variable that points the agent (and its status command) at one account's
   * folder; an agent with both is one whose lost sign-in wmux reports per
   * account (shared/agentAuthLost). `unseenCredentials` are ways the agent
   * runs that its status command does not report (an API key in the
   * environment, another model provider in its config): while one is present a
   * "signed out" answer is read as "cannot tell". `offlineEnv`: variables under
   * which the status command was measured to open no network connection and
   * give the same answer; a check that must not contact the vendor (a box's
   * check before it starts the agent for another PC) runs only for an agent
   * that declares it, and with it.
   */
  readonly loginStatus:
    | { readonly args: readonly string[]; readonly read: 'json-logged-in'; readonly accountEnv?: 'CLAUDE_CONFIG_DIR' | 'CODEX_HOME'; readonly unseenCredentials?: UnseenCredentials; readonly offlineEnv?: Readonly<Record<string, string>> }
    | { readonly args: readonly string[]; readonly read: 'exit-code'; readonly signedOutText: string; readonly accountEnv?: 'CLAUDE_CONFIG_DIR' | 'CODEX_HOME'; readonly unseenCredentials?: UnseenCredentials; readonly offlineEnv?: Readonly<Record<string, string>> }
    | { readonly read: 'none' };
  /** Below this version the card says "update recommended" (never forced). */
  readonly updateFloor: string;
  /**
   * The vendor's documented native installer, verbatim, with where it was
   * copied from. Bundled with the app, never fetched (src/shared/agentInstall.ts).
   * `posix` runs in the user's own shell; `win32` in PowerShell. `requires`
   * lists programs the line calls that are checked before it is offered.
   */
  readonly install: {
    readonly posix: { readonly command: string; readonly requires: readonly string[] };
    readonly win32: { readonly command: string };
    readonly source: string;
    /** Opened when an install fails or cannot run here. */
    readonly officialPage: string;
    /** The vendor's other documented ways on one platform, each verbatim with
     *  its own source, offered after the line above. On Windows each runs in
     *  PowerShell. `requires` as above. */
    readonly more?: readonly AgentInstallAlternative[];
  };
  /** The agent's own first-run screens have a guide card
   *  (src/shared/claudeFirstRun.ts `claudeSetupScreen`). */
  readonly firstRunScreens?: 'claude';
  /** The "Agent ready" step shows this card only once the agent is found:
   *  wmux knows the agent, but does not ask a new user to install it. */
  readonly card?: 'when-installed';
}

/**
 * One registry row. Every field after `display` is optional and declares a
 * capability; its comment names the consumer that reads it.
 */
export interface AgentIdentityRow {
  readonly slug: string;
  readonly display: string;
  /** Launcher stem typed in a pane, when it differs from the slug (kiro ships
   *  `kiro-cli`). Read by `KNOWN_AGENT_STEMS` and the model-flag table. */
  readonly launcher?: string;
  /** `false` keeps the launcher out of the role-binding rewrite
   *  (`KNOWN_AGENT_STEMS`): fan-out may launch it, a role binding never does. */
  readonly roleBinding?: false;
  /** Where Settings › Roles offers this agent in its agent picker (1 = first).
   *  Unset: not offered there (a custom agent can still be bound). Never set
   *  on a row with `roleBinding: false`. */
  readonly rolePicker?: number;
  /** The CLI refuses a positional first prompt: `flag` goes right before it,
   *  and any of `accepts` already on the line means none is needed
   *  (orchestratorRole). */
  readonly promptFlag?: { readonly flag: string; readonly accepts: readonly string[] };
  /** The CLI's verified model flag, `<flag> <model>` (orchestratorRole). */
  readonly modelFlag?: string;
  /** Session resume grammar (agentResume `resumeGrammarFor`). */
  readonly resume?: AgentResumeSpec;
  /** Claude Code's permission-mode launch flags can be re-applied on resume
   *  (agentResume `agentSupportsPermissionFlag`). */
  readonly permissions?: 'permission-mode';
  /** The flags that make this agent ask before it acts, for the `manual`
   *  worker mode (workerLaunch): put right after the launcher, ahead of the
   *  prompt, once every permission choice `replaces` names is taken off the
   *  line. Claude's comes from its permission mode (`permissions`) instead. An
   *  agent with neither is not started in manual mode. */
  readonly askMode?: {
    readonly flags: string;
    readonly replaces: {
      /** Flags that take a value (`--flag v`, `--flag=v`, `-fv`). */
      readonly flags: readonly string[];
      /** Flags that take none. */
      readonly switches?: readonly string[];
      /** Config overrides whose key is a permission choice (`-c key=v`). */
      readonly config?: { readonly flags: readonly string[]; readonly keys: readonly string[] };
    };
  };
  /** Names a process tracker sees for this agent besides the slug: npm package
   *  names it runs under, and native executable names (AgentProcessTracker). */
  readonly process?: { readonly packages?: readonly string[]; readonly executables?: readonly string[] };
  /** A screen profile exists in `src/main/pty/AgentDetector.ts`. */
  readonly detect?: 'screen';
  /** Hook bridge flavour; see {@link AgentHooksFlavour}. */
  readonly hooks?: AgentHooksFlavour;
  /** Its transcript marks a turn that ended on an API error
   *  (`isApiErrorMessage`), read when the StopFailure hook is not installed
   *  (daemon/transcript/apiErrorTurnEnd). */
  readonly apiErrorTurnEnd?: true;
  /** Agent Teams teammates write their own transcripts in the session's
   *  `subagents/` folder (daemon/transcript/teammateActivity). */
  readonly teammateTranscripts?: true;
  /** In a pane it talks to its vendor through a relay in the daemon
   *  (daemon/web/codexPaneRelays), so it cannot outlive that daemon (daemon
   *  recovery after a crash). */
  readonly daemonRelay?: true;
  /** In a WSL pane its transcript is `~/.claude/projects/<project>/<id>.jsonl`
   *  inside the distro, read through the distro share
   *  (daemon/hooks/transcriptPathGuard, proveWslTranscriptPath). */
  readonly wslTranscript?: true;
  /** MCP registration target (src/shared/mcpTargets.ts). */
  readonly mcp?: AgentMcpTargetSpec;
  /** Per-session local connector launch syntax (shared/connectorTerminal). */
  readonly connectorLaunch?: 'mcp-json' | 'mcp-toml';
  /** The pane is a TUI chat box: a pasted line lands in a composer, not a
   *  shell, so a channel wake nudge may carry the message body
   *  (channelWakeWorker `mayCarryBody`). */
  readonly tuiComposer?: true;
  /** Terminal dialog family; see {@link AgentDialogFamily}. */
  readonly dialogs?: AgentDialogFamily;
  /** The daemon send queue can hold this agent's sends (web chatWire). */
  readonly sendQueue?: true;
  /** File-transcript chat capabilities (nativeChatBridge). */
  readonly terminalChat?: AgentTerminalChatSpec;
  /** Multi-account support; see {@link AgentAccountsKind}. */
  readonly accounts?: AgentAccountsKind;
  /** A conversation can continue on another account-store account: its
   *  transcript is one `<configDir>/projects/<project>/<id>.jsonl`, and the
   *  exact resume under that account's CLAUDE_CONFIG_DIR picks the copy up
   *  (src/daemon/continueOnAccount.ts). */
  readonly continueOnAccount?: true;
  /** A running agent that stopped on an expired sign-in picks up a new one, so
   *  its pane gets one continue message once the account works
   *  (src/daemon/authResume/AuthResumeRegistry.ts). Not Codex: its panes share
   *  one server per account, and that it re-reads a new sign-in is unproven. */
  readonly continueAfterSignIn?: true;
  /** A conversation can continue on another paired PC: its transcript is one
   *  `projects/<folder>/<id>.jsonl` and a `<id>/` folder beside it, <folder>
   *  named by claudeProjectFolder, and the exact resume there picks it up
   *  (src/shared/a2aContinue.ts). */
  readonly continueOnPc?: true;
  /** wmux reads this agent's per-account 5h usage (the statusline push and
   *  the usage API), so the usage reserve can hold its unattended starts
   *  (src/main/usage/usageReserve.ts). */
  readonly usageReserve?: true;
  /** A double ESC at rest, with an empty composer, opens the agent's own
   *  Rewind picker (src/daemon/transcript/openClaudeRewind.ts). */
  readonly rewindPicker?: true;
  /** Its TUI conversation can continue in chat v2: the TUI is stopped and the
   *  chat driver resumes the same session id (src/daemon/chat/v2/fromTerminal.ts). */
  readonly continueInChat?: true;
  /** Listed in Settings -> Token usage (activeProviders). */
  readonly tokenUsage?: true;
  /** Has a model discovery source (modelCatalog). */
  readonly modelCatalog?: true;
  /** A pane whose hooks do not report reads running while the tracked
   *  process is alive and its window title shows the agent's running title
   *  (agentTitleRules RUNNING_TITLE; DaemonPTYBridge noteCodexTitleSpinner).
   *  Claude's spinner has its own path in the bridge, so it is not listed. */
  readonly titleRunning?: true;
  /** #2673 — a pane whose hooks do not report reads its turns off the agent's
   *  window title: the running title (`◐`/`◑`) holds for the whole turn and
   *  the idle one (`✳`) follows its end (DaemonPTYBridge noteClaudeTitle and
   *  its idle edge). */
  readonly titleTurns?: true;
  /** First-run "Agent ready" card; see {@link AgentSetupSpec}. */
  readonly setup?: AgentSetupSpec;
  /** What the fan-out first-run watch looks for on a freshly launched worker
   *  (shared/agentFirstRun): `all` its first-run screens, dismissing the
   *  one-shot interstitials; `trust` only its folder-trust dialog, which is
   *  reported and never answered. Absent: not watched. */
  readonly firstRunWatch?: 'all' | 'trust';
  /** Launched with CLAUDE_CODE_SANDBOXED=1 (shared/agentFirstRun), it shows no
   *  folder-trust dialog, so a pane wmux launched that way may count as clear
   *  of one (input.rpc trustProvenClear). */
  readonly sandboxedNoTrustDialog?: true;
  /** The daemon's draft flag (`hasDraft`) is checked against the screen and
   *  cleared once the composer is drawn empty (daemon/draftScreen.ts), so a
   *  delivery may refuse on it (input.rpc). Without this, a draft erased with
   *  Backspace keeps the flag set. */
  readonly draftScreenChecked?: true;
  /** How wmux sees this agent hit its usage limit, so its pane is held until
   *  the window resets (src/shared/usageLimit.ts): its StopFailure hook, or a
   *  limit row on its screen (AgentDetector). Unset: never held. */
  readonly usageLimit?: 'hook' | 'screen';
}

/**
 * The canonical agent table. `slug` is the routing key: lowercase, no
 * whitespace, and never containing `:` -- `HookSignalRouter.key()` builds
 * `${slug}:${ptyId}:${kind}` and `dropPty` scans for the `:${ptyId}:`
 * substring, so a slug carrying a colon would make that scan ambiguous.
 *
 * `display` is what a human sees (sidebar label, pane badge). It travels on
 * the `agent.event` wire instead of the slug, because main reads that payload
 * straight into the sidebar and back through `agentDisplayToSlug`.
 *
 * Row order is load-bearing: the lists derived from it (MCP targets, token
 * usage providers, model catalog agents) keep it.
 */
export const AGENT_IDENTITIES = [
  {
    slug: 'claude',
    rolePicker: 1,
    display: 'Claude Code',
    usageLimit: 'hook',
    firstRunWatch: 'all',
    sandboxedNoTrustDialog: true,
    draftScreenChecked: true,
    connectorLaunch: 'mcp-json',
    modelFlag: '--model',
    resume: { picker: '--resume', exact: '--resume {id}', pin: '--session-id', idFormat: 'uuid' },
    permissions: 'permission-mode',
    process: { packages: ['claude-code', '@anthropic-ai/claude-code'] },
    detect: 'screen',
    hooks: 'claude',
    apiErrorTurnEnd: true,
    teammateTranscripts: true,
    wslTranscript: true,
    mcp: { format: 'json', configPath: ['.claude.json'], createIfMissing: true, savesUnderLock: true, verified: true, autoRegister: true },
    tuiComposer: true,
    dialogs: 'claude',
    sendQueue: true,
    terminalChat: { send: true, cancel: true, images: true, queue: true },
    accounts: 'account-store',
    continueOnAccount: true,
    continueAfterSignIn: true,
    continueOnPc: true,
    usageReserve: true,
    rewindPicker: true,
    continueInChat: true,
    tokenUsage: true,
    modelCatalog: true,
    titleTurns: true,
    setup: {
      binary: 'claude',
      // Native installer: https://code.claude.com/docs/en/setup (~/.local/bin).
      native: { posix: ['.local', 'bin', 'claude'], win32: { root: 'home', path: ['.local', 'bin', 'claude.exe'] } },
      npm: { package: ['@anthropic-ai', 'claude-code'], winEntries: [['bin', 'claude.exe'], ['cli.js']] },
      // `claude auth status --help`: "--json  Output as JSON (default)".
      // Measured on 2.1.305: exit 0 + "loggedIn": true / exit 1 + false.
      // offlineEnv measured on 2.1.322 (Linux, strace): without it every run
      // opens one TLS connection to the vendor, signed out too; with it none,
      // and the same rc 1 + loggedIn:false.
      loginStatus: {
        args: ['auth', 'status', '--json'], read: 'json-logged-in', accountEnv: 'CLAUDE_CONFIG_DIR',
        offlineEnv: { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' },
      },
      // The interrupt / Stop hook findings the hook bridge is built on
      // (src/shared/hooks/interruptKeystroke.ts, HookSignalRouter.ts).
      updateFloor: '2.1.236',
      // https://code.claude.com/docs/en/setup, "Native Install (Recommended)":
      // macOS, Linux, WSL / Windows PowerShell ("You do not need to run as
      // Administrator"). Checked 2026-10-21.
      install: {
        posix: { command: 'curl -fsSL https://claude.ai/install.sh | bash', requires: ['curl', 'bash'] },
        win32: { command: 'irm https://claude.ai/install.ps1 | iex' },
        source: 'https://code.claude.com/docs/en/setup',
        officialPage: 'https://code.claude.com/docs/en/setup',
      },
      firstRunScreens: 'claude',
    },
  },
  {
    slug: 'codex',
    daemonRelay: true,
    rolePicker: 2,
    display: 'Codex CLI',
    usageLimit: 'screen',
    connectorLaunch: 'mcp-toml',
    modelFlag: '--model',
    // Verified against codex-cli 0.162.1 --help: `-a` takes on-request or
    // never; `-s` takes read-only, workspace-write or danger-full-access. Its
    // read-only sandbox with approval on request asks before an edit, a
    // command outside it, or network access. A `-c sandbox_permissions=…`
    // grant goes too: how it combines with read-only is not verified. Its
    // approvals go to the person (`approvals_reviewer=user`, one of user,
    // auto_review and guardian_subagent in 0.162.1's config), not an
    // automatic reviewer a config file or the line may name.
    askMode: {
      flags: '-a on-request -s read-only -c approvals_reviewer=user',
      replaces: {
        flags: ['-a', '--ask-for-approval', '-s', '--sandbox'],
        switches: ['--approve-for-me', '--dangerously-bypass-approvals-and-sandbox', '--yolo'],
        config: { flags: ['-c', '--config'], keys: ['approval_policy', 'sandbox_mode', 'sandbox_permissions', 'approvals_reviewer'] },
      },
    },
    resume: { picker: 'resume', exact: 'resume {id}', idFormat: 'uuid' },
    detect: 'screen',
    hooks: 'codex',
    mcp: {
      format: 'toml',
      configPath: ['.codex', 'config.toml'],
      createIfMissing: false,
      verified: true,
      autoRegister: true,
    },
    tuiComposer: true,
    sendQueue: true,
    // queue: measured on codex-cli 0.162.1, Enter typed mid-turn goes into the
    // running turn, and Tab queues the prompt for the next one.
    terminalChat: { send: true, cancel: true, queue: true },
    accounts: 'account-store',
    tokenUsage: true,
    modelCatalog: true,
    titleRunning: true,
    setup: {
      binary: 'codex',
      // Standalone installers: https://chatgpt.com/codex/install.sh
      // (`$HOME/.local/bin`) and https://chatgpt.com/codex/install.ps1
      // (`%LOCALAPPDATA%\Programs\OpenAI\Codex\bin`).
      native: {
        posix: ['.local', 'bin', 'codex'],
        win32: { root: 'LOCALAPPDATA', path: ['Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe'] },
      },
      npm: { package: ['@openai', 'codex'], winEntries: [['bin', 'codex.js']], besideShim: true },
      // `codex login --help`: "status  Show login status". Measured on
      // codex-cli 0.163.0: exit 0 signed in, exit 1 + "Not logged in".
      // `codex login status` says "Not logged in" (exit 1) with only an API key
      // in the environment or another model_provider configured (checked on
      // codex-cli 0.142.5, 2026-10-24), and Codex runs with either.
      loginStatus: {
        args: ['login', 'status'], read: 'exit-code', signedOutText: 'not logged in', accountEnv: 'CODEX_HOME',
        unseenCredentials: { env: ['OPENAI_API_KEY', 'CODEX_API_KEY'], configKey: { dir: '.codex', file: 'config.toml', key: 'model_provider', ownValue: 'openai', profile: { key: 'profile', table: 'profiles' } } },
      },
      // One background server per account, which pane identity relies on
      // (src/mcp/codexThreadIdentity.ts).
      updateFloor: '0.157.0',
      // https://github.com/openai/codex README, "Mac or Linux" / "Windows"
      // (also https://learn.chatgpt.com/docs/codex/cli). `-ExecutionPolicy
      // ByPass` is the vendor's own text, kept verbatim. Checked 2026-10-21.
      install: {
        posix: { command: 'curl -fsSL https://chatgpt.com/codex/install.sh | sh', requires: ['curl', 'sh'] },
        win32: { command: 'powershell -ExecutionPolicy ByPass -c "irm https://chatgpt.com/codex/install.ps1 | iex"' },
        source: 'https://github.com/openai/codex#readme',
        officialPage: 'https://learn.chatgpt.com/docs/codex/cli',
      },
    },
  },
  {
    slug: 'gemini',
    rolePicker: 4,
    display: 'Gemini CLI',
    usageLimit: 'screen',
    firstRunWatch: 'trust',
    process: { packages: ['gemini-cli', '@google/gemini-cli'] },
    detect: 'screen',
    hooks: 'gemini',
    mcp: {
      format: 'json',
      configPath: ['.gemini', 'settings.json'],
      createIfMissing: false,
      verified: false,
      autoRegister: true,
    },
    tuiComposer: true,
  },
  { slug: 'aider', display: 'Aider', detect: 'screen', tuiComposer: true },
  { slug: 'opencode', display: 'OpenCode', rolePicker: 3, detect: 'screen', hooks: 'opencode', tuiComposer: true, sendQueue: true },
  {
    // https://docs.github.com/en/copilot/reference/cli-command-reference and
    // https://github.com/github/copilot-cli/blob/main/changelog.md, checked
    // 2026-10-26: "Bare `--resume` (no value) shows an interactive session
    // picker", `--resume=SESSION-ID` resumes one, and a session id is a UUID.
    // `--session-id` (1.0.51) could pin a fresh launch, but a pin rewrites the
    // launch line, so it waits for a live check.
    slug: 'copilot',
    display: 'GitHub Copilot CLI',
    detect: 'screen',
    hooks: 'copilot',
    tuiComposer: true,
    resume: { picker: '--resume', exact: '--resume={id}', idFormat: 'uuid' },
    setup: {
      binary: 'copilot',
      card: 'when-installed',
      // https://github.com/github/copilot-cli/blob/main/install.sh:
      // PREFIX="${PREFIX:-$HOME/.local}", INSTALL_DIR="$PREFIX/bin". The WinGet
      // package is a portable zip whose command is `copilot`
      // (microsoft/winget-pkgs manifests/g/GitHub/Copilot), linked here.
      native: { posix: ['.local', 'bin', 'copilot'], win32: { root: 'LOCALAPPDATA', path: ['Microsoft', 'WinGet', 'Links', 'copilot.exe'] } },
      // package.json `bin`: { "copilot": "npm-loader.js" }.
      npm: { package: ['@github', 'copilot'], winEntries: [['npm-loader.js']], besideShim: true },
      // Copilot signs in on its first run (/login) or with `copilot login`;
      // no status subcommand is documented.
      loginStatus: { read: 'none' },
      // 0.0.407: "`--resume` creates new sessions with provided UUID", the
      // oldest entry showing `--resume` taking an id.
      updateFloor: '0.0.407',
      // https://docs.github.com/en/copilot/how-tos/set-up/install-copilot-cli,
      // checked 2026-10-26. Homebrew is left out: the README and the docs give
      // it two different ways.
      install: {
        posix: { command: 'curl -fsSL https://gh.io/copilot-install | bash', requires: ['curl', 'bash'] },
        win32: { command: 'winget install GitHub.Copilot' },
        source: 'https://docs.github.com/en/copilot/how-tos/set-up/install-copilot-cli',
        officialPage: 'https://docs.github.com/en/copilot/how-tos/set-up/install-copilot-cli',
        more: [
          { platform: 'posix', via: 'npm', command: 'npm install -g @github/copilot', requires: ['npm'], source: 'https://docs.github.com/en/copilot/how-tos/set-up/install-copilot-cli' },
          { platform: 'win32', via: 'npm', command: 'npm install -g @github/copilot', requires: ['npm'], source: 'https://docs.github.com/en/copilot/how-tos/set-up/install-copilot-cli' },
        ],
      },
    },
  },
  { slug: 'openclaude', display: 'OpenClaude', detect: 'screen', hooks: 'openclaude', dialogs: 'claude' },
  {
    slug: 'kiro',
    display: 'Kiro CLI',
    launcher: 'kiro-cli',
    process: { executables: ['kiro-cli'] },
    detect: 'screen',
    hooks: 'kiro',
  },
  {
    // A fan-out-only launcher (src/shared/fanoutPreset.ts). `grok --model <id>`
    // verified 2026-09-26 (grok 1.0.x); an unknown id is refused.
    slug: 'grok',
    display: 'Grok',
    roleBinding: false,
    modelFlag: '--model',
    // Verified against grok 1.0.70 --help: `--permission-mode` takes default,
    // acceptEdits, auto, dontAsk, bypassPermissions or plan; `--always-approve`
    // approves all. `default` asks.
    askMode: { flags: '--permission-mode default', replaces: { flags: ['--permission-mode'], switches: ['--always-approve'] } },
    detect: 'screen',
    hooks: 'grok',
    setup: {
      binary: 'grok',
      // Both installers put it in ~/.grok/bin (install.sh BIN_DIR; the
      // getting-started guide: "The PowerShell installer automatically adds
      // `%USERPROFILE%\.grok\bin` to your User PATH").
      native: { posix: ['.grok', 'bin', 'grok'], win32: { root: 'home', path: ['.grok', 'bin', 'grok.exe'] } },
      // Grok signs in on its first run (browser OAuth, or XAI_API_KEY) and
      // documents `grok login` / `grok logout`, but no status subcommand.
      loginStatus: { read: 'none' },
      // `--model` (modelFlag above) verified on 1.0.x.
      updateFloor: '1.0.0',
      // https://docs.x.ai/build/overview, "Install"; the same two lines in
      // https://github.com/xai-org/grok-build README, "Installing the released
      // binary". Checked 2026-10-23.
      install: {
        posix: { command: 'curl -fsSL https://x.ai/cli/install.sh | bash', requires: ['curl', 'bash'] },
        win32: { command: 'irm https://x.ai/cli/install.ps1 | iex' },
        source: 'https://docs.x.ai/build/overview',
        officialPage: 'https://docs.x.ai/build/overview',
        more: [{
          // The package id from the vendor's own WinGet note ("winget upgrade
          // --id xAI.GrokBuild -e"); the manifest's publisher is xAI Corp.
          platform: 'win32',
          via: 'winget',
          command: 'winget install --id xAI.GrokBuild -e',
          // winget.exe is an app execution alias (a reparse point a file check
          // cannot read), so it is not checked: a missing winget fails the line,
          // and the card then opens the official page.
          requires: [],
          source: 'https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/01-getting-started.md',
        }],
      },
    },
  },
  {
    slug: 'agy',
    rolePicker: 5,
    display: 'Antigravity CLI',
    usageLimit: 'screen',
    // agy answers a bare argument with "Prompts are read only from -p/--print,
    // -i/--prompt-interactive, or stdin", while `agy -i "<prompt>"` runs the
    // prompt and keeps the session open. Verified 2026-09-30, agy 1.2.14.
    promptFlag: { flag: '-i', accepts: ['-i', '--prompt-interactive', '-p', '--print'] },
    // Verified 2026-09-29 (agy 1.2.13): the id must be a full `agy models` id
    // (effort suffix included); an unknown id is refused with the model list.
    modelFlag: '--model',
    detect: 'screen',
    // Antigravity (Google's successor to the Gemini CLI) reads MCP servers from
    // `~/.gemini/config/mcp_config.json` (the `mcpServers` JSON shape `agy mcp
    // add` writes). Opt-in only: agy is commonly a restricted worker, so wmux
    // never adds its tools on its own.
    mcp: {
      format: 'json',
      configPath: ['.gemini', 'config', 'mcp_config.json'],
      createIfMissing: false,
      verified: false,
      autoRegister: false,
    },
    tuiComposer: true,
    accounts: 'agy-service',
    tokenUsage: true,
    modelCatalog: true,
    setup: {
      binary: 'agy',
      // "Default install paths": ~/.local/bin/agy, and
      // C:\Users\<username>\AppData\Local\agy\bin (agy.exe).
      native: { posix: ['.local', 'bin', 'agy'], win32: { root: 'LOCALAPPDATA', path: ['agy', 'bin', 'agy.exe'] } },
      // agy signs in from its own first run (Google sign-in, kept in the OS
      // keyring; `/logout` inside the session) and documents no status
      // subcommand.
      loginStatus: { read: 'none' },
      // `-i` and `--model` (promptFlag, modelFlag above) verified on 1.2.13.
      updateFloor: '1.2.13',
      // https://antigravity.google/docs/getting-started (CLI tab), also on
      // https://antigravity.google/download. Checked 2026-10-23.
      install: {
        posix: { command: 'curl -fsSL https://antigravity.google/cli/install.sh | bash', requires: ['curl', 'bash'] },
        win32: { command: 'irm https://antigravity.google/cli/install.ps1 | iex' },
        source: 'https://antigravity.google/docs/getting-started',
        officialPage: 'https://antigravity.google/docs/getting-started',
      },
    },
  },
  {
    // Qwen Code. Options from the official CLI (QwenLM/qwen-code
    // packages/cli/src/config/top-level-options.ts, checked 2026-10-23):
    // `--resume` "Use without an ID to show session picker", `--resume <id>`
    // resumes that session, `--session-id` "Specify a session ID for this run"
    // (a UUID). The conversation is `<projects>/<cwd>/chats/<id>.jsonl`
    // (src/daemon/transcript/qwenTranscript.ts).
    slug: 'qwen',
    display: 'Qwen Code',
    firstRunWatch: 'trust',
    resume: { picker: '--resume', exact: '--resume {id}', pin: '--session-id', idFormat: 'uuid' },
    process: { packages: ['@qwen-code/qwen-code'] },
    detect: 'screen',
    hooks: 'qwen',
    mcp: {
      format: 'json',
      configPath: ['.qwen', 'settings.json'],
      createIfMissing: false,
      verified: false,
      autoRegister: true,
    },
    setup: {
      binary: 'qwen',
      // The standalone installers (install-qwen-standalone.sh: ~/.local/bin;
      // the Windows .bat: %LOCALAPPDATA%\qwen-code). On Windows that is the
      // archive's own `bin\qwen.cmd`, which runs its bundled node.exe and sets
      // the launcher path Qwen reads to call itself again (QwenLM/qwen-code
      // scripts/create-standalone-package.js `writeShims`), so the card runs
      // the shim rather than its script (resolveClaudeLaunch wraps a .cmd).
      native: {
        posix: ['.local', 'bin', 'qwen'],
        win32: { root: 'LOCALAPPDATA', path: ['qwen-code', 'qwen-code', 'bin', 'qwen.cmd'] },
      },
      // package.json `bin`: { "qwen": "cli-entry.js" }.
      npm: { package: ['@qwen-code', 'qwen-code'], winEntries: [['cli-entry.js']], besideShim: true },
      // Qwen signs in inside a session (`/auth`); the standalone `qwen auth`
      // command was removed, so there is no status subcommand to read.
      loginStatus: { read: 'none' },
      // The version whose `--resume` / `--session-id` were checked (above).
      updateFloor: '0.26.0',
      // https://github.com/QwenLM/qwen-code README, "Installation" (the
      // standalone script first, then "NPM / Homebrew"). Checked 2026-10-23.
      install: {
        posix: {
          command: 'curl -fsSL https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/installation/install-qwen-standalone.sh | bash',
          requires: ['curl', 'bash'],
        },
        win32: { command: 'irm https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/installation/install-qwen-standalone.ps1 | iex' },
        source: 'https://github.com/QwenLM/qwen-code#installation',
        officialPage: 'https://github.com/QwenLM/qwen-code#installation',
        more: [
          {
            platform: 'posix',
            via: 'npm',
            command: 'npm install -g @qwen-code/qwen-code@latest',
            requires: ['npm'],
            source: 'https://github.com/QwenLM/qwen-code#installation',
          },
          {
            platform: 'win32',
            via: 'npm',
            command: 'npm install -g @qwen-code/qwen-code@latest',
            requires: ['npm'],
            source: 'https://github.com/QwenLM/qwen-code#installation',
          },
          {
            platform: 'posix',
            via: 'brew',
            command: 'brew install qwen-code',
            requires: ['brew'],
            source: 'https://github.com/QwenLM/qwen-code#installation',
          },
        ],
      },
    },
  },
  {
    // Kimi Code CLI. https://www.kimi.com/code/docs/en/kimi-code-cli/reference/kimi-command
    // (checked 2026-10-23): `--session` with no id opens a selector, `--session
    // <id>` opens that session. Its ids are its own (not UUIDs) and no launch
    // flag sets one, so wmux offers the picker only. npm package from
    // https://www.kimi.com/code/docs/en/kimi-code-cli/guides/getting-started.html.
    slug: 'kimi',
    display: 'Kimi Code CLI',
    resume: { picker: '--session', idFormat: 'picker-only' },
    process: { packages: ['@moonshot-ai/kimi-code'] },
    setup: {
      binary: 'kimi',
      // install.sh / install.ps1: KIMI_INSTALL_DIR defaults to ~/.kimi-code
      // (%USERPROFILE%\.kimi-code), the binary in its bin folder.
      native: { posix: ['.kimi-code', 'bin', 'kimi'], win32: { root: 'home', path: ['.kimi-code', 'bin', 'kimi.exe'] } },
      // package.json `bin`: { "kimi": "dist/main.mjs" }.
      npm: { package: ['@moonshot-ai', 'kimi-code'], winEntries: [['dist', 'main.mjs']], besideShim: true },
      // Kimi signs in inside a session (`/login`) and documents no status
      // subcommand.
      loginStatus: { read: 'none' },
      // The 2.x CLI whose `--session` was checked (above); a 1.x `kimi` is the
      // older Python agent.
      updateFloor: '2.3.0',
      // https://www.kimi.com/code/docs/en/kimi-code-cli/guides/getting-started.html,
      // "Installation" (the install script first, then npm and pnpm). Checked
      // 2026-10-23.
      install: {
        posix: { command: 'curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash', requires: ['curl', 'bash'] },
        win32: { command: 'irm https://code.kimi.com/kimi-code/install.ps1 | iex' },
        source: 'https://www.kimi.com/code/docs/en/kimi-code-cli/guides/getting-started.html',
        officialPage: 'https://www.kimi.com/code/docs/en/kimi-code-cli/guides/getting-started.html',
        more: [
          {
            platform: 'posix',
            via: 'npm',
            command: 'npm install -g @moonshot-ai/kimi-code',
            requires: ['npm'],
            source: 'https://www.kimi.com/code/docs/en/kimi-code-cli/guides/getting-started.html',
          },
          {
            platform: 'win32',
            via: 'npm',
            command: 'npm install -g @moonshot-ai/kimi-code',
            requires: ['npm'],
            source: 'https://www.kimi.com/code/docs/en/kimi-code-cli/guides/getting-started.html',
          },
          // macOS / Linux only: pnpm's Windows global folder is not one the
          // card can find the package in afterwards.
          {
            platform: 'posix',
            via: 'pnpm',
            command: 'pnpm add -g @moonshot-ai/kimi-code',
            requires: ['pnpm'],
            source: 'https://www.kimi.com/code/docs/en/kimi-code-cli/guides/getting-started.html',
          },
        ],
      },
    },
  },
  {
    // Amp. https://ampcode.com/docs/cli, checked 2026-10-26. It resumes with
    // `amp threads continue T-<uuid>`: a subcommand with its own id form and no
    // picker, which a picker flag after the launcher cannot express, so no
    // `resume`. Its native binary is named `amp`, which the process tracker
    // matches by the slug. No screen profile yet: none captured from a live TUI.
    slug: 'amp',
    display: 'Amp',
    roleBinding: false,
    setup: {
      binary: 'amp',
      card: 'when-installed',
      // install.sh: "Installs Amp into ~/.amp/bin and links it onto your PATH";
      // install.ps1: "$HOME\.amp\bin (default)". Both honour AMP_HOME.
      native: { posix: ['.amp', 'bin', 'amp'], win32: { root: 'home', path: ['.amp', 'bin', 'amp.exe'] } },
      // `amp login` adds an account; no status subcommand is documented.
      loginStatus: { read: 'none' },
      // Nothing version-dependent is relied on.
      updateFloor: '0.0.0',
      // https://ampcode.com/docs/cli, its macOS/Linux and Windows tabs. The npm
      // package is not offered: https://ampcode.com/news/npm-package-changes
      // recommends the install script over it. Checked 2026-10-26.
      install: {
        posix: { command: 'curl -fsSL https://ampcode.com/install.sh | bash', requires: ['curl', 'bash'] },
        win32: { command: 'powershell -c "irm https://ampcode.com/install.ps1 | iex"' },
        source: 'https://ampcode.com/docs/cli',
        officialPage: 'https://ampcode.com/docs/cli',
        more: [{
          platform: 'posix',
          via: 'brew',
          command: 'brew install ampcode/tap/ampcode',
          requires: ['brew'],
          source: 'https://ampcode.com/docs/cli',
        }],
      },
    },
  },
  {
    // Droid (Factory). https://docs.factory.com/droid-cli/cli-reference.md and
    // https://docs.factory.com/changelog/release-notes.md, checked 2026-10-26.
    // No `resume`: a bare `--resume` opens a picker only since v0.211.0 ("Use
    // --resume to choose a recent session"); before that, and as the reference
    // still says, it "defaults to last modified", which would reopen the
    // folder's newest conversation in every pane (#1946). Nothing here knows the
    // installed version when a pane is restored. `--resume <sessionId>` documents
    // no id format, and no launch flag sets a new id.
    // The native binary is named `droid`, which the tracker matches by the slug.
    slug: 'droid',
    display: 'Droid',
    roleBinding: false,
    setup: {
      binary: 'droid',
      card: 'when-installed',
      // https://app.factory.ai/cli: DST="$HOME/.local/bin";
      // https://app.factory.ai/cli/windows: Join-Path $env:USERPROFILE "bin".
      native: { posix: ['.local', 'bin', 'droid'], win32: { root: 'home', path: ['bin', 'droid.exe'] } },
      // Droid signs in through the browser on its first run (or FACTORY_API_KEY);
      // `/status` is a slash command, not a status subcommand.
      loginStatus: { read: 'none' },
      // Nothing version-dependent is relied on.
      updateFloor: '0.0.0',
      install: {
        posix: { command: 'curl -fsSL https://app.factory.ai/cli | sh', requires: ['curl', 'sh'] },
        win32: { command: 'irm https://app.factory.ai/cli/windows | iex' },
        source: 'https://docs.factory.com/droid-cli/cli-reference.md',
        officialPage: 'https://docs.factory.com/droid-cli/quickstart.md',
        // The npm package's Windows bin is an extension-less node script, so
        // no `npm` entrypoint is listed; its PATH `.cmd` shim is still found.
        more: [
          { platform: 'posix', via: 'npm', command: 'npm install -g droid', requires: ['npm'], source: 'https://docs.factory.com/droid-cli/cli-reference.md' },
          { platform: 'win32', via: 'npm', command: 'npm install -g droid', requires: ['npm'], source: 'https://docs.factory.com/droid-cli/cli-reference.md' },
        ],
      },
    },
  },
  {
    // Pi. https://github.com/earendil-works/pi at d5b3de22d0e24a3e9c38a9410d3329b099717283,
    // packages/coding-agent/docs/cli.md and docs/sessions.md, checked
    // 2026-10-26: `-r, --resume` "Opens the session selector", `--session
    // <path|id>` opens that session, and a session id "is a UUID" by default.
    // `--session-id` (0.76.0) could pin a fresh launch, but a pin rewrites the
    // launch line, so it waits for a live check. It sets process.title to `pi`;
    // on Windows the image stays node, matched by its package below.
    slug: 'pi',
    display: 'Pi',
    roleBinding: false,
    resume: { picker: '--resume', exact: '--session {id}', idFormat: 'uuid' },
    process: { packages: ['@earendil-works/pi-coding-agent', '@mariozechner/pi-coding-agent'] },
    detect: 'screen',
    setup: {
      binary: 'pi',
      card: 'when-installed',
      // From https://pi.dev/install.sh and https://pi.dev/install.ps1 (read
      // 2026-10-26): the launcher is ~/.pi/agent/bin/pi, linked into a PATH
      // folder; on Windows %USERPROFILE%\.pi\agent\bin\pi.cmd.
      native: { posix: ['.pi', 'agent', 'bin', 'pi'], win32: { root: 'home', path: ['.pi', 'agent', 'bin', 'pi.cmd'] } },
      // package.json `bin`: { "pi": "dist/bundle/cli.js" }. The old
      // @mariozechner name is deprecated.
      npm: { package: ['@earendil-works', 'pi-coding-agent'], winEntries: [['dist', 'bundle', 'cli.js']], besideShim: true },
      // Pi signs in inside its session (/login); `pi auth check` needs a
      // provider or model to ask about, so the card does not run it.
      loginStatus: { read: 'none' },
      // The first release under the @earendil-works package the card looks for.
      updateFloor: '0.74.0',
      // packages/coding-agent/README.md at the commit above.
      install: {
        posix: { command: 'curl -fsSL https://pi.dev/install.sh | sh', requires: ['curl', 'sh'] },
        win32: { command: 'powershell -c "irm https://pi.dev/install.ps1 | iex"' },
        source: 'https://github.com/earendil-works/pi/blob/d5b3de22d0e24a3e9c38a9410d3329b099717283/packages/coding-agent/README.md',
        officialPage: 'https://github.com/earendil-works/pi/tree/main/packages/coding-agent',
        more: [
          { platform: 'posix', via: 'npm', command: 'npm install -g --ignore-scripts @earendil-works/pi-coding-agent', requires: ['npm'], source: 'https://github.com/earendil-works/pi/blob/d5b3de22d0e24a3e9c38a9410d3329b099717283/packages/coding-agent/README.md' },
          { platform: 'win32', via: 'npm', command: 'npm install -g --ignore-scripts @earendil-works/pi-coding-agent', requires: ['npm'], source: 'https://github.com/earendil-works/pi/blob/d5b3de22d0e24a3e9c38a9410d3329b099717283/packages/coding-agent/README.md' },
        ],
      },
    },
  },
  {
    // Oh My Pi (`omp`, @oh-my-pi/pi-coding-agent 19.2.1, package.json `bin`:
    // { "omp": "dist/cli.js" }). It loads no hook commands from a config file;
    // its status comes from the wmux extension `wmux setup-hooks --agent omp`
    // writes to ~/.omp/agent/extensions/ (integrations/omp), which runs the
    // shared bridge per lifecycle event (#3276).
    slug: 'omp',
    display: 'Oh My Pi',
    roleBinding: false,
    process: { packages: ['@oh-my-pi/pi-coding-agent'] },
    hooks: 'omp',
  },
  {
    // jcode (https://github.com/1jehuang/jcode), a Rust agent harness. Its
    // observer hooks in ~/.jcode/config.toml `[hooks]` (docs/HOOKS.md) run
    // integrations/jcode/bin/wmux-jcode-bridge.mjs, which feeds the shared
    // bridge (#3067). A bare `jcode --resume` opens its session picker
    // (docs/RESUME_BEHAVIOR.md); its ids (`session_<name>_<ms>_<hex>`) are
    // not UUIDs and no launch flag sets one, so wmux offers the picker only.
    slug: 'jcode',
    display: 'jcode',
    roleBinding: false,
    resume: { picker: '--resume', idFormat: 'picker-only' },
    hooks: 'jcode',
  },
  {
    // Cursor CLI. https://cursor.com/docs/cli/reference/parameters and
    // https://cursor.com/docs/cli/changelog, checked 2026-10-26. Its primary
    // command is now `agent`, with `cursor-agent` kept "as a
    // backward-compatible alias"; the slug and launcher are `cursor-agent`,
    // since a bare `agent` (or `cursor`, the editor's own command) would name
    // other programs. 2026-07-06: "`agent ls`, `agent --resume`, and `/resume`
    // open All chats", so a bare `--resume` is the picker; `--resume [chatId]`
    // documents no id format, so wmux offers the picker only.
    // The tracker names a native `cursor-agent` image; an install that runs it
    // as node on versions/<v>/index.js is not named (it never was).
    slug: 'cursor-agent',
    display: 'Cursor CLI',
    roleBinding: false,
    resume: { picker: '--resume', idFormat: 'picker-only' },
    setup: {
      binary: 'cursor-agent',
      card: 'when-installed',
      // https://cursor.com/install links ~/.local/bin/cursor-agent (and agent)
      // to the versioned executable; https://cursor.com/install?win32=true
      // copies cursor-agent.exe into %LOCALAPPDATA%\cursor-agent.
      native: { posix: ['.local', 'bin', 'cursor-agent'], win32: { root: 'LOCALAPPDATA', path: ['cursor-agent', 'cursor-agent.exe'] } },
      // `agent status` exists, but its output and exit code are not documented.
      loginStatus: { read: 'none' },
      // The picker form of `--resume` (above). Versions are YYYY.MM.DD-<hash>.
      updateFloor: '2026.7.6',
      // https://cursor.com/docs/cli/installation, checked 2026-10-26.
      install: {
        posix: { command: 'curl https://cursor.com/install -fsS | bash', requires: ['curl', 'bash'] },
        win32: { command: "irm 'https://cursor.com/install?win32=true' | iex" },
        source: 'https://cursor.com/docs/cli/installation',
        officialPage: 'https://cursor.com/docs/cli/installation',
      },
    },
  },
  {
    // DeepSeek Harness (`dsh`). https://github.com/deepseek-ai/deepseek-harness
    // at 22ddee3792402c3e70ec5f86a63c3e3e895a2f60, checked 2026-10-26.
    // Pre-1.0 (npm latest 0.2.1-rc.2): flags may change. It documents no resume
    // picker, and `--session-id` only adopts an existing headless session, so
    // no `resume`. npm only (`npx @deepseek-ai/dsh web`) and no native
    // installer, so no setup card. package.json `bin`: { "dsh": "lib/bin.js" }.
    slug: 'dsh',
    display: 'DeepSeek Harness',
    roleBinding: false,
    process: { packages: ['@deepseek-ai/dsh'] },
  },
  {
    // Hermes Agent (Nous Research), https://github.com/NousResearch/hermes-agent.
    // Read from the installed sources of v0.19.0 and v0.22.5, 2026-10-29.
    // `hermes` is a Python console script (pyproject `[project.scripts]`
    // hermes = "hermes_cli.main:main"), so the process is the environment's
    // interpreter running it: measured `…/venv/bin/python3 …/venv/bin/hermes`.
    // The tracker names it by that script, which is the slug; its optional Ink
    // TUI is a node child of that process. Its installer is an editable install
    // of a git checkout, so the image check also accepts the `hermes_agent`
    // dist-info (AgentProcessTracker isAgentImage).
    // No hooks and no screen profile. Its conversation is read from its own
    // session database, not a transcript file (transcript/HermesChatService.ts). No `resume`:
    // its `--resume` / `-c` grammar is not verified here. No `mcp`: wmux's
    // Hermes integration (Bots) owns that configuration.
    slug: 'hermes',
    display: 'Hermes Agent',
    roleBinding: false,
  },
  {
    // Mistral Vibe (`vibe`), Mistral's terminal coding agent. Its docs,
    // checked 2026-12-06: https://docs.mistral.ai/vibe/code/cli/work-with-cli,
    // https://docs.mistral.ai/getting-started/quickstarts/vibe-code/install-cli.
    // Installed with uv (`uv tool install --python 3.14 mistral-vibe`, or
    // `curl -LsSf https://mistral.ai/vibe/install.sh | bash`, which runs it):
    // `vibe` is a Python console script (pyproject `[project.scripts]` vibe =
    // "vibe.cli.launcher:main"), so the process is the tool environment's
    // interpreter running `<env>/bin/vibe`, and the image check takes its
    // `vibe` package (AgentProcessTracker). No setup card: the card is UI.
    // `vibe --resume` opens its session picker; `--resume SESSION_ID` takes the
    // full or an 8-character short id, a format it does not document, and no
    // launch flag sets one, so wmux offers the picker only.
    // No `mcp`: `~/.vibe/config.toml` lists servers as `[[mcp_servers]]` (an
    // array of tables, each with a `name`), not the `[mcp_servers.<name>]` map
    // the toml adapter writes. No screen profile: the docs show no idle, busy or
    // approval text. Its `notification` hooks (`approval_requested`,
    // `turn_completed`, in `~/.vibe/hooks.toml`) are where a hook bridge would
    // read its status; none is wired yet.
    slug: 'vibe',
    display: 'Vibe',
    roleBinding: false,
    resume: { picker: '--resume', idFormat: 'picker-only' },
  },
] as const satisfies readonly AgentIdentityRow[];

/** SLUG-form agent identifier. Derived, so it can never drift from the table. */
export type AgentSlug = (typeof AGENT_IDENTITIES)[number]['slug'];

/**
 * See `loginStatus.unseenCredentials`. `configKey.dir` is the account folder's
 * default under the home folder; `ownValue` is the value that still means the
 * agent's own sign-in (Codex's default provider), so it is not another
 * credential. `profile` names the top-level key that selects a profile and the
 * table the profiles live in: the selected profile's value wins over the
 * top-level one, and a profile nobody selected does not count.
 */
export interface UnseenCredentials {
  readonly env: readonly string[];
  readonly configKey?: {
    readonly dir: string; readonly file: string; readonly key: string; readonly ownValue: string;
    readonly profile?: { readonly key: string; readonly table: string };
  };
}

/** Human-facing agent name. */
export type AgentDisplayName = (typeof AGENT_IDENTITIES)[number]['display'];

/**
 * The slugs whose row declares capability `K`, as a type. Lets a consumer's
 * closed union (`McpTarget.id`, `ActiveProviderId`) follow the table.
 */
export type AgentSlugWith<K extends keyof AgentIdentityRow> =
  Extract<(typeof AGENT_IDENTITIES)[number], { readonly [P in K]: unknown }>['slug'];

/**
 * The table widened to the row interface. Read capabilities through this:
 * `AGENT_IDENTITIES[number]` is a union of literal row shapes, and a field one
 * shape lacks cannot be read off the union.
 */
export const AGENT_ROWS: readonly (AgentIdentityRow & { readonly slug: AgentSlug })[] = AGENT_IDENTITIES;

/** Every slug, in table order. */
export const AGENT_SLUGS: readonly AgentSlug[] = AGENT_IDENTITIES.map((a) => a.slug);

/**
 * Runtime membership test set. Several boundaries need a closed set rather than
 * a type: the daemon RPC envelope guard (`isAgentSignal`), the resume-binding
 * validator, and the channel candidate seeder all receive untrusted strings.
 */
export const AGENT_SLUG_SET: ReadonlySet<string> = new Set<string>(AGENT_SLUGS);

/** Narrow an untrusted string to a known slug. */
export function isAgentSlug(value: unknown): value is AgentSlug {
  return typeof value === 'string' && AGENT_SLUG_SET.has(value);
}

const ROW_BY_SLUG: ReadonlyMap<string, AgentIdentityRow & { readonly slug: AgentSlug }> = new Map(
  AGENT_ROWS.map((a) => [a.slug, a]),
);

/**
 * The registry row for a slug, or `undefined` for anything unrecognised. A Map,
 * not an object index, so a slug from another machine such as `constructor`
 * cannot answer with something off a prototype (#1342).
 */
export function agentRow(slug: string | null | undefined): (AgentIdentityRow & { readonly slug: AgentSlug }) | undefined {
  return typeof slug === 'string' ? ROW_BY_SLUG.get(slug) : undefined;
}

/** The slugs whose row declares capability `key`, in table order. */
export function agentSlugsWith<K extends keyof AgentIdentityRow>(key: K): AgentSlugWith<K>[] {
  return AGENT_ROWS.filter((a) => a[key] !== undefined).map((a) => a.slug as AgentSlugWith<K>);
}

/** {@link AgentSlugWith} for one value of the capability: the slugs whose row
 *  sets `key` to `value`. */
export type AgentSlugWithValue<K extends keyof AgentIdentityRow, V extends NonNullable<AgentIdentityRow[K]>> =
  Extract<(typeof AGENT_IDENTITIES)[number], { readonly [P in K]: V }>['slug'];

/** The slugs whose row sets capability `key` to `value`, in table order. */
export function agentSlugsWithValue<K extends keyof AgentIdentityRow, V extends NonNullable<AgentIdentityRow[K]>>(
  key: K,
  value: V,
): AgentSlugWithValue<K, V>[] {
  return AGENT_ROWS.filter((a) => a[key] === value).map((a) => a.slug as AgentSlugWithValue<K, V>);
}

/** The agents with an account store: several signed-in accounts, each in its
 *  own config folder (`accounts: 'account-store'`). */
export type AccountStoreVendor = AgentSlugWithValue<'accounts', 'account-store'>;
export const ACCOUNT_STORE_VENDORS: readonly AccountStoreVendor[] = agentSlugsWithValue('accounts', 'account-store');

/** Narrow an untrusted string to an account-store agent. */
export function isAccountStoreVendor(value: unknown): value is AccountStoreVendor {
  return typeof value === 'string' && (ACCOUNT_STORE_VENDORS as readonly string[]).includes(value);
}

/** The agents Settings › Roles offers in its agent picker, in `rolePicker` order. */
export const ROLE_PICKER_AGENTS: readonly AgentSlugWith<'rolePicker'>[] = AGENT_ROWS
  .filter((a) => a.rolePicker !== undefined)
  .sort((a, b) => (a.rolePicker ?? 0) - (b.rolePicker ?? 0))
  .map((a) => a.slug as AgentSlugWith<'rolePicker'>);

/** The stem a pane types to launch this agent (the slug unless the row says otherwise). */
export function agentLauncherStem(row: AgentIdentityRow): string {
  return row.launcher ?? row.slug;
}

/** The hook bridge an agent reports through, or undefined when it has none. */
export function agentHooksFlavour(slug: string | null | undefined): AgentHooksFlavour | undefined {
  return agentRow(slug)?.hooks;
}

const DISPLAY_BY_SLUG: ReadonlyMap<string, string> = new Map(
  AGENT_IDENTITIES.map((a) => [a.slug, a.display]),
);

const SLUG_BY_DISPLAY: ReadonlyMap<string, AgentSlug> = new Map(
  AGENT_IDENTITIES.map((a) => [a.display, a.slug]),
);

/**
 * slug -> display name.
 *
 * Total over `AgentSlug`, so the non-null assertion is sound: the map is built
 * from the same array the type is derived from.
 */
export function agentSlugToDisplay(slug: AgentSlug): string {
  return DISPLAY_BY_SLUG.get(slug) as string;
}

/**
 * display name -> slug, or `undefined` for anything unrecognised.
 *
 * Callers pass whatever a pane reported, including `''` for "no agent detected
 * yet", so an unknown value is an ordinary outcome and not an error.
 */
export function agentDisplayToSlug(display: string): AgentSlug | undefined {
  return SLUG_BY_DISPLAY.get(display);
}
