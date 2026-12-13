import type { SpawnKind } from '../../shared/spawnKind';
import type { DeadPaneRecovery } from '../../shared/ptyRecovery';
import type { FanoutOrigin } from '../../shared/fanoutOrigin';
import { applyRoleBinding, type RoleBinding, type WmuxTools } from '../../shared/orchestratorRole';
import { customAgentStem, findCustomAgent, type CustomAgent } from '../../shared/customAgents';
import { commandLauncherStem } from '../../shared/fanoutPreset';
import { isLinuxCwd } from '../../shared/wslTarget';
import { wslShareToLinux } from '../../shared/wslPaths';
import { isWslShellPath } from '../../shared/wslDistro';

export interface PtyCreateOptions {
  /** The custom agent definition the launch line was built from: main lets
   *  the line through only when it is the one the person allowed. */
  customAgent?: CustomAgent;
  /** The line opens `customAgent`'s session picker (a recovered pane's
   *  resume); main allows only its exact line. */
  customAgentResume?: boolean;
  /** A role binding's wmux MCP tool level; main splices the flags into
   *  initialCommand (it knows where the bundle lives) and drops the hint. */
  wmuxTools?: { tools: WmuxTools; role?: string };
  shell?: string;
  cwd?: string;
  /** A WSL pane's distribution (main validates it; see pty.handler). */
  wslDistro?: string;
  /** Run as the live WSL pane with this pty id runs (its distro and user):
   *  a conversation continued from it on a token account. Main resolves it. */
  wslFrom?: string;
  /** Known-dead session cwd candidates. Main validates them in order and
   * falls back to home; ordinary blank-surface creates leave this absent. */
  recoveryCwds?: Pick<DeadPaneRecovery, 'spawnCwd' | 'cwd' | 'wslTarget' | 'args' | 'sourceSessionId'>;
  cols?: number;
  rows?: number;
  workspaceId?: string;
  surfaceId?: string;
  /**
   * 스폰 출처 (실행 컨텍스트 env 정책). 사용자가 UI로 직접 여는 셸 pane만
   * 'user-shell'로 스탬프해 자격증명을 투과받는다. 프로그래매틱 스폰(MCP·project
   * seed)은 스탬프를 생략 → main이 fail-closed로 gated 처리.
   */
  spawnKind?: SpawnKind;
  /** Fan-out task pane: main stamps the workspace's depth-1 lineage with this
   *  owner inside the create, before the PTY exists. */
  fanoutTaskOf?: string;
  /** Fan-out task pane: who asked, stamped on the lineage with the owner. */
  fanoutOrigin?: FanoutOrigin;
  /** Fan-out task pane of a bot: its single-use secret grant (opaque). */
  secretGrant?: string;
  /** Fan-out task pane: the task launch it is for (main records it). */
  fanoutLaunch?: { taskId: string; gen: number };
  /**
   * Workspace profile env overlay. Merged into the new PTY's environment AFTER
   * the safe-inherited baseline and BEFORE wmux identity vars are forced, so a
   * profile can configure tools (CLAUDE_CONFIG_DIR, etc.) but never spoof
   * WMUX_WORKSPACE_ID / WMUX_SURFACE_ID / WMUX_SOCKET_PATH.
   */
  env?: Record<string, string>;
  /** Account-login tabs only; ordinary WSL panes retain their Linux profiles. */
  wslAccountLoginEnvKey?: 'CLAUDE_CONFIG_DIR' | 'CODEX_HOME';
  /** A re-sign-in tab for a WSL account home: this variable runs as that account in WSL (main checks it). */
  wslAccountHomeKey?: 'CLAUDE_CONFIG_DIR' | 'CODEX_HOME';
  /** With `wslAccountHomeKey`: the Linux user whose home the sign-in is for
   *  (main honours only a user it has seen in that distro). */
  wslUser?: string;
  /** Agent-setup panes: main skips the workspace's bound-account env. */
  ignoreAccountBinding?: boolean;
  /** Run on this registered account instead of the workspace's bound one of
   *  its vendor (its folder and vault). Main resolves the id; an unknown one
   *  refuses the create. */
  accountId?: string;
  /**
   * Startup command written into the new pane's shell after creation (NOT
   * spawned as the executable — preserves shell-allowlist + quoting behavior).
   */
  initialCommand?: string;
  /** The pane runs its agents inside the worker fence (main/agents/
   *  paneFence.ts): a claude launch starts fenced or not at all. */
  workerFence?: boolean;
  /**
   * X8 exec-style unit: run this command as the pane's ROOT process (daemon
   * mode only). Set by the AppLayout funnel for a supervised wmux.json leaf —
   * mutually exclusive with `initialCommand` in practice (the funnel picks one).
   */
  exec?: string;
  /**
   * X8 supervision policy. Present alongside `exec`; arms the daemon's
   * PaneSupervisor. `limit` fields are pre-filled from the SSOT defaults at the
   * funnel, so they arrive complete here.
   */
  supervision?: {
    restart: 'on-failure' | 'always';
    limit?: { burst?: number; healthyUptimeSec?: number };
    /** U-PERM: consent-gated permission-restore bit (funnel-computed). Daemon
     * mode only; forwarded through pty.create to the daemon's supervision policy. */
    restorePermissionMode?: boolean;
  };
}

export interface SurfaceCwdHealInput {
  spawnedCwd?: string;
  requestedCwd?: string;
  recoveryCwds?: Pick<DeadPaneRecovery, 'spawnCwd' | 'cwd' | 'wslTarget' | 'args' | 'sourceSessionId'>;
}

import type { WorkspaceProfile } from '../../shared/types';

const LEGACY_DEFAULT_SHELL_VALUES = new Set(['powershell', 'cmd', 'gitbash', 'wsl']);

function isExecutableShellValue(shell: string | undefined): shell is string {
  if (!shell) return false;
  if (LEGACY_DEFAULT_SHELL_VALUES.has(shell)) return false;
  return shell.includes('\\') || shell.includes('/') || shell.toLowerCase().endsWith('.exe');
}

/**
 * Fill in the Settings default shell when the create names none. Not for a
 * WSL share folder: the folder itself picks the shell (main starts WSL in
 * that distro), and the default is a choice made for Windows folders. A shell
 * the create names is still kept. A create for a workspace goes through
 * resolvePaneShell, which puts the workspace's own shell before this.
 */
export function withDefaultShell<T extends PtyCreateOptions>(
  options: T,
  defaultShell: string | undefined,
): T & { shell?: string } {
  if (options.shell || !isExecutableShellValue(defaultShell)) return options;
  if (typeof options.cwd === 'string' && wslShareToLinux(options.cwd)) return options;
  return { ...options, shell: defaultShell };
}

/**
 * What the app detects right now: the shell paths of shell:list and the WSL
 * distributions of shell:wsl-distros. An empty list, or `wslDistros` null,
 * is unknown (not asked, the enumeration failed, or it found none): it
 * neither confirms a workspace choice nor proves it gone.
 */
export interface ShellCatalog {
  shells: readonly string[];
  wslDistros: readonly string[] | null;
}

export type PaneShellSource = 'explicit' | 'workspace' | 'global' | 'none';

export interface PaneShellResolution<T> {
  options: T & { shell?: string; wslDistro?: string };
  source: PaneShellSource;
  /** The workspace's shell choice, no longer detected (`reason`: the shell, or
   *  only its WSL distribution): the create fell back past it. */
  stale?: { shell: string; wslDistro?: string; reason: 'shell' | 'distro' };
  /** The workspace's shell choice could not be confirmed (an unknown list):
   *  the create fell back past it without calling it gone. */
  unchecked?: true;
}

/** Windows paths compare without case or separator differences; others exactly. */
export function sameShellPath(a: string, b: string): boolean {
  if (a === b) return true;
  const windowsish = /^[a-z]:[\\/]/i.test(a) || /^[a-z]:[\\/]/i.test(b);
  return windowsish && a.replace(/\//g, '\\').toLowerCase() === b.replace(/\//g, '\\').toLowerCase();
}

/**
 * The shell a NEW pane starts in, one rule for every create:
 *   1. a shell the create names itself (an MCP surface.new `shell`, a WSL
 *      session's seed, a sign-in tab) is kept as it is;
 *   2. a WSL share folder picks its own (main starts WSL in its distro), as
 *      it already did over the global default;
 *   3. the workspace profile's shell (and WSL distribution), when the catalog
 *      lists it, or when no catalog was given (null: a prediction only;
 *      every create passes one, utils/paneShell.ts);
 *   4. the Settings default shell (withDefaultShell);
 *   5. none: main starts the platform default.
 * A workspace choice the catalog no longer lists comes back as `stale`; one
 * it cannot confirm (an unknown list) comes back `unchecked`. Either way the
 * create falls through to 4 instead of spawning a shell or distribution that
 * may be gone.
 * Pure: no IPC. utils/paneShell.ts reads the catalog and shows the notice.
 */
export function resolvePaneShell<T extends PtyCreateOptions>(
  options: T,
  profile: WorkspaceProfile | undefined,
  defaultShell: string | undefined,
  catalog: ShellCatalog | null,
): PaneShellResolution<T> {
  if (options.shell) return { options, source: 'explicit' };
  if (typeof options.cwd === 'string' && wslShareToLinux(options.cwd)) return { options, source: 'none' };
  let stale: PaneShellResolution<T>['stale'];
  let unchecked: true | undefined;
  const wanted = profile?.shell;
  if (wanted) {
    const distro = isWslShellPath(wanted) ? profile?.wslDistro : undefined;
    const distros = catalog?.wslDistros ?? [];
    // 'yes' listed, 'no' a known list without it, 'unknown' an empty list.
    const shellSeen = catalog === null ? 'yes'
      : catalog.shells.length === 0 ? 'unknown'
      : catalog.shells.some((p) => sameShellPath(p, wanted)) ? 'yes' : 'no';
    const distroSeen = !distro || catalog === null ? 'yes'
      : distros.length === 0 ? 'unknown'
      : distros.some((d) => d.toLowerCase() === distro.toLowerCase()) ? 'yes' : 'no';
    if (shellSeen === 'yes' && distroSeen === 'yes') {
      return {
        options: { ...options, shell: wanted, ...(distro && options.wslDistro === undefined ? { wslDistro: distro } : {}) },
        source: 'workspace',
      };
    }
    if (shellSeen === 'no') stale = distro ? { shell: wanted, wslDistro: distro, reason: 'shell' } : { shell: wanted, reason: 'shell' };
    else if (shellSeen === 'yes' && distroSeen === 'no') stale = { shell: wanted, wslDistro: distro!, reason: 'distro' };
    else unchecked = true;
  }
  const withGlobal = withDefaultShell(options, defaultShell);
  return { options: withGlobal, source: withGlobal.shell ? 'global' : 'none', ...(stale ? { stale } : {}), ...(unchecked ? { unchecked } : {}) };
}

/**
 * Overlay a workspace profile onto PTY create options for a NEW pane.
 *
 * - Profile env is merged UNDER any caller-supplied pane env (so an explicit
 *   per-pane override wins over the workspace default).
 * - The profile's defaultPaneCommand becomes `initialCommand` only when the
 *   caller didn't already specify one (an explicit command always wins).
 *
 * Pure and side-effect-free: returns the original object untouched when there
 * is no profile, so callsites with no configured workspace stay byte-identical.
 */
export function withWorkspaceProfile<T extends PtyCreateOptions>(
  options: T,
  profile: WorkspaceProfile | undefined,
): T {
  if (!profile) return options;
  const next: T = { ...options };
  if (profile.env && Object.keys(profile.env).length > 0) {
    next.env = { ...profile.env, ...(options.env ?? {}) };
  }
  if (profile.defaultPaneCommand && next.initialCommand === undefined) {
    next.initialCommand = profile.defaultPaneCommand;
  }
  // New panes start in the worker fence; a caller that says otherwise (a
  // tab restarted with its own switch) wins.
  if (profile.fenceAgents === true && next.workerFence === undefined) next.workerFence = true;
  return next;
}

/**
 * D2 — overlay a role's enforced agent/model binding onto the command a NEW pane
 * is created to run, when the pane's role is known at seed time (project layout /
 * saved teams). Applied ALONGSIDE withWorkspaceProfile at the command-assembly
 * sites so a seeded agent gets the same enforcement the orchestrator's
 * input.send rewrite provides.
 *
 * Covers BOTH bootstrap shapes the funnel can pick, since a wmux.json leaf may
 * declare a role next to either one:
 *   - `initialCommand` — typed into the pane's shell after boot,
 *   - `exec` — the X8 supervised unit run as the pane's root process.
 * Leaving `exec` out would have made `role` + `restart` on the same leaf a
 * silent no-op, which is the exact shape of dishonesty this feature is meant to
 * avoid. Only one is ever set at a time (the funnel chooses), but both are
 * handled rather than assumed.
 *
 * Pure + no-op-safe: returns the original object untouched when there is no
 * binding or no command to rewrite, or when the command already carries an
 * explicit `--model` (the transparent-rewrite rules live in applyRoleBinding). A
 * brand-new empty pane whose role is assigned AFTER creation is NOT covered here
 * — its enforcement guarantee is the Stage-2 input.send rewrite.
 */
export function withRoleBinding<T extends PtyCreateOptions>(
  options: T,
  binding: RoleBinding | undefined,
  role?: string,
  /** Fan-out only: extra launcher stems to treat as agents (applyRoleBinding). */
  extraAgents?: ReadonlySet<string>,
  /** The operator's custom agents (applyRoleBinding). */
  customAgents?: readonly CustomAgent[],
): T {
  if (!binding) return options;
  const next = { ...options };
  let touched = false;
  // The tool level only means something for the agent the binding names, so it
  // rides along only when the launch line (after the rewrite below) runs it.
  for (const field of ['initialCommand', 'exec'] as const) {
    const before = options[field];
    if (before === undefined) continue;
    // `exec` is spawned as the pane's root process, so it cannot be prose typed
    // at a live agent — the shape a supervised agent leaf uses (`claude /loop`)
    // is a launch, and the submitted-line prose gate would wrongly reject it.
    const { command, changed } = applyRoleBinding(before, binding, {
      spawnedProcess: field === 'exec',
      ...(extraAgents ? { extraAgents } : {}),
      ...(customAgents?.length ? { customAgents } : {}),
    });
    if (!changed) continue;
    next[field] = command;
    touched = true;
    // Audit trail: this path alters what a pane will RUN with no request/response
    // to carry a note (unlike input.send, which reports `enforcedModel` back to
    // the caller), so the rewrite would otherwise be invisible.
    console.log('[wmux:role-binding] seed command rewritten', { role, field, before, after: command });
  }
  // A line built for one of the operator's custom agents says which
  // definition it was built from (main checks it is the allowed one).
  const custom = binding.agent ? findCustomAgent(binding.agent, customAgents) : undefined;
  if (custom && next.initialCommand !== undefined && commandLauncherStem(next.initialCommand) === customAgentStem(custom)) {
    next.customAgent = custom;
    touched = true;
  }
  const launch = next.initialCommand;
  if (binding.tools && binding.agent && launch && commandLauncherStem(launch) === binding.agent) {
    next.wmuxTools = { tools: binding.tools, ...(role ? { role } : {}) };
    touched = true;
  }
  return touched ? next : options;
}

/**
 * A WSL share cwd the pty create handler turned into a WSL shell is stored on
 * the surface as the Linux path (`/home/me/repo`). A split seeded from it
 * carries no source shell, so main would see a bare Linux cwd and not know the
 * distro. When the workspace default is a WSL share, put the seed back inside
 * that share (`\\\\wsl.localhost\\<distro>\\home\\me\\repo`) so main converts
 * it the same way. Any other seed or profile is returned untouched.
 */
function rebaseLinuxSeed(seed: string, profileCwd: string | undefined): string | undefined {
  if (!profileCwd || !seed.startsWith('/') || !isLinuxCwd(seed)) return seed;
  const share = wslShareToLinux(profileCwd);
  if (!share) return seed;
  // A literal backslash is an ordinary Linux name character but a separator in
  // the share path, so rebasing would open a different directory: not inherited.
  if (seed.includes('\\')) return undefined;
  return `\\\\wsl.localhost\\${share.distro}${seed.replace(/\//g, '\\')}`;
}

/**
 * Resolve the starting directory for a NEW terminal (issues #173/#174/#175).
 *
 * Priority: split-inherited cwd (when the toggle is on) > workspace
 * profile.startupCwd > global startupDirectory setting > undefined (the spawn
 * layer falls back to os.homedir()). Every value is best-effort: main's
 * validateCwd tolerantly drops non-existent/UNC/non-directory paths, so a
 * stale seed or a typo'd setting can never fail the spawn.
 */
export function resolveStartupCwd(args: {
  splitSeed?: string;
  splitInheritsCwd: boolean;
  profile?: WorkspaceProfile;
  startupDirectory?: string;
}): string | undefined {
  if (args.splitInheritsCwd && args.splitSeed) {
    const seed = rebaseLinuxSeed(args.splitSeed, args.profile?.startupCwd);
    if (seed !== undefined) return seed;
  }
  if (args.profile?.startupCwd) return args.profile.startupCwd;
  if (args.startupDirectory && args.startupDirectory.trim().length > 0) return args.startupDirectory.trim();
  return undefined;
}

/**
 * Resolve the starting directory when a mounted Terminal SELF-CREATES a PTY
 * (issue #515). This is a fresh shell for an ordinary blank surface — recovery
 * blank-slate or an unclassified rebind failure — so the workspace default is
 * authoritative and OUTRANKS the surface's tracked cwd. A known daemon
 * tombstone takes #650's separate recoveryCwds path and does not call this
 * resolver.
 *
 * Priority differs from resolveStartupCwd on purpose: profile.startupCwd >
 * surface.cwd (prop) > global startupDirectory > undefined. A contaminated
 * surface whose tracked cwd points at home (funnel addSurface stored the main-
 * side homedir fallback, or an OSC-7-less agent pane never updated it) must NOT
 * win, or the reporter's panes never heal back to the configured startup dir.
 * When there is no profile.startupCwd the existing non-empty surface.cwd is
 * still honored, so a correctly-tracked pane respawns in place.
 */
export function resolveRespawnCwd(args: {
  surfaceCwd?: string;
  profile?: WorkspaceProfile;
  startupDirectory?: string;
}): string | undefined {
  if (args.profile?.startupCwd) return args.profile.startupCwd;
  if (args.surfaceCwd && args.surfaceCwd.trim().length > 0) return args.surfaceCwd;
  if (args.startupDirectory && args.startupDirectory.trim().length > 0) return args.startupDirectory.trim();
  return undefined;
}

/**
 * Decide whether main's actual spawn cwd is safe to persist on the surface.
 * Ordinary creates preserve the #515 policy: an explicit request must match,
 * while an unspecified request may accept main's home/default. A known-dead
 * replacement may persist only one of its two recovery candidates; if main
 * rejected both and fell back to home, keeping the old surface cwd avoids
 * turning that fallback into the next pane's apparent working directory.
 */
export function shouldHealSurfaceCwd({
  spawnedCwd,
  requestedCwd,
  recoveryCwds,
}: SurfaceCwdHealInput): boolean {
  if (!spawnedCwd) return false;
  const normalize = (value: string) => {
    let normalized = value.replace(/\\/g, '/').replace(/\/+$/, '');
    // Match the renderer's existing cwd policy: Windows drive letters are
    // case-insensitive, while POSIX path segments retain their case.
    if (/^[A-Za-z]:\//.test(normalized)) {
      normalized = normalized[0].toLowerCase() + normalized.slice(1);
    }
    return normalized;
  };
  const spawned = normalize(spawnedCwd);

  if (recoveryCwds !== undefined) {
    return [recoveryCwds.spawnCwd, recoveryCwds.cwd]
      .some((candidate) => candidate !== undefined && normalize(candidate) === spawned);
  }

  return requestedCwd === undefined || normalize(requestedCwd) === spawned;
}

/**
 * Human-readable shell label derived from an executable path
 * (e.g. `C:\\…\\pwsh.exe` → "PowerShell 7"). Used for the surface tab title
 * when a PTY is adopted. Lifted out of AppLayout so the eager-spawn path in
 * the `pane.split` RPC handler (background-workspace split, #236) produces the
 * exact same labels as the empty-leaf PTY funnel.
 */
export function shellDisplayName(shellPath: string): string {
  const base = shellPath.replace(/\\/g, '/').split('/').pop()?.toLowerCase() || '';
  if (base.includes('pwsh')) return 'PowerShell 7';
  if (base.includes('powershell')) return 'PowerShell';
  if (base.includes('bash')) return 'Bash';
  if (base.includes('wsl')) return 'WSL';
  if (base.includes('cmd')) return 'CMD';
  if (base.includes('zsh')) return 'Zsh';
  if (base.includes('fish')) return 'Fish';
  // Strip extension and capitalize
  const name = base.replace(/\.exe$/i, '');
  return name.charAt(0).toUpperCase() + name.slice(1);
}
