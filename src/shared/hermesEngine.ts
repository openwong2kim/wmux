// ─── The Hermes bot engine's readiness (FACTORY_HERMES_READINESS) ──────────
//
// Whether a bot on Hermes Agent (Nous Research) can run on this computer,
// answered without a model turn: `hermes` is found, its version is in the
// range wmux was tested against, wmux's own Hermes home has a model, and the
// settings wmux writes there read back as written (main/factory/
// hermesEngine.ts). Never carries a credential or any part of one.

/** The Hermes Agent project page (https only; opened via shell.openExternal). */
export const HERMES_INSTALL_URL = 'https://github.com/NousResearch/hermes-agent';

/** The oldest Hermes wmux runs bots on. */
export const HERMES_VERSION_MIN = '0.22.5';
/** The first Hermes release wmux has not been tested against. */
export const HERMES_VERSION_BELOW = '1.1.0';
/** The releases wmux runs bots on: from `min`, below `below`. One between two
 *  ranges is updated to the next. */
export const HERMES_VERSION_RANGES: readonly { min: string; below: string }[] = [
  { min: HERMES_VERSION_MIN, below: '0.23.0' },
  { min: '1.0.6', below: HERMES_VERSION_BELOW },
];

/** What adds Hermes's MCP support to an install that lacks it. For wmux's own
 *  home it needs that home named (main/factory/hermesEngine.ts hermesHomeLine). */
export const HERMES_MCP_FIX_COMMAND = 'hermes pm install --extra mcp';

export type HermesNotReadyReason =
  | 'not-installed'
  /** Older than the tested range it is next to: the owner updates Hermes. */
  | 'outdated'
  /** At or past HERMES_VERSION_BELOW: wmux has not been tested on it. */
  | 'unsupported'
  /** A checkout of Hermes's main branch, past its last release: the owner
   *  moves it to the stable channel. */
  | 'main-branch'
  /** Hermes inside its desktop app, which wmux cannot prepare a copy from. */
  | 'desktop-app'
  /** The install does not say which release it is (no install stamp): the
   *  owner updates Hermes. */
  | 'no-release'
  /** The install is half updated (its stamp names another commit, or its own
   *  dependencies are not recorded): the owner runs `hermes update`. */
  | 'install-unclear'
  /** The install names itself through a link (`/tmp/x` for `/private/tmp/x`);
   *  running it from wmux would rewrite its launchers. */
  | 'linked-path'
  /** The owner's Hermes is being updated right now. */
  | 'updating'
  /** wmux's copy of Hermes's dependencies is being built (`place`). */
  | 'preparing'
  /** That build failed; wmux tries it again by itself. */
  | 'prepare-failed'
  /** wmux's Hermes home holds plugins (`place`), which a bot does not run with. */
  | 'plugins'
  /** wmux's Hermes home has no model yet: the owner runs the setup once. */
  | 'not-set-up'
  /** Hermes cannot load MCP servers (its `mcp` extra is missing), so a bot
   *  would run without the wmux tools: `hermes pm install --extra mcp`. */
  | 'mcp-missing'
  /** A setting wmux writes does not read back as written. */
  | 'config-mismatch'
  | 'unknown';

export interface HermesReadiness {
  ready: boolean;
  /** Set when `ready` is false. */
  reason?: HermesNotReadyReason;
  /** The version of the install `hermes` runs, when it was read (from the
   *  install's files, main/factory/hermesInstall.ts). */
  version?: string;
  /** A short, credential-free detail for the owner (English). */
  message?: string;
  /** `preparing`: the folder the copy goes to. `plugins`: their folder. */
  place?: string;
  /** A command that fixes it, for the owner's shell. */
  command?: string;
  /** The packages some model providers and web search services need could not
   *  be added (tried again later). Bots run without. */
  optional?: 'failed';
}

function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

/** Where `version` (X.Y.Z, or X.Y.Z-<pre>) stands against the tested ranges.
 *  A pre-release comes before its release, so 0.22.5-rc1 is outdated. Pure. */
export function hermesVersionStatus(version: string): 'ok' | 'outdated' | 'unsupported' {
  const [core, pre] = version.split('-', 2);
  for (const r of HERMES_VERSION_RANGES) {
    const min = compareVersions(core, r.min);
    if (min < 0 || (min === 0 && pre !== undefined)) return 'outdated';
    if (compareVersions(core, r.below) < 0) return 'ok';
  }
  return 'unsupported';
}

/** The release an outdated `version` is updated to, at least. Pure. */
export function hermesUpdateTo(version: string): string {
  const core = version.split('-', 1)[0];
  return HERMES_VERSION_RANGES.find((r) => compareVersions(core, r.min) <= 0)?.min ?? HERMES_VERSION_MIN;
}

// ─── My Hermes: the owner's own Hermes profile (FACTORY_MY_HERMES) ─────────
//
// A bot on "My Hermes" (BotEngine `mode: 'own'`) would use the owner's own
// Hermes profile: `~/.hermes` (profile `default`) or `~/.hermes/profiles/<n>`.
// wmux never writes there; its readiness is read-only (main/factory/
// myHermes.ts). This version stores the choice but does not run it.

/** What moves a main-branch checkout to releases: the first command only
 *  records the channel. */
export const HERMES_STABLE_COMMAND = 'hermes update --set-channel stable; hermes update';

/** What the owner runs to update their own Hermes (wmux never does). */
export const HERMES_UPDATE_COMMAND = 'hermes update';

export type MyHermesNotReadyReason =
  /** v1 runs on macOS and Linux only. */
  | 'unsupported-os'
  | 'not-installed'
  /** The `hermes` found is not the one installed in this Hermes home. */
  | 'foreign-install'
  | 'outdated'
  | 'unsupported'
  /** The profile's folder is gone. */
  | 'profile-missing'
  /** `hermes acp --check` failed (its ACP support is missing). */
  | 'acp-missing'
  | 'no-model'
  /** approvals.mode is `off`: every command would run unasked. */
  | 'approvals-off'
  /** An MCP server named wmux (or mcp-wmux) is in the profile's config. */
  | 'wmux-mcp'
  /** A messaging platform is turned on in the profile's config or `.env`. */
  | 'messengers'
  /** The profile's gateway is running messaging platforms now. */
  | 'gateway-messengers'
  /** The profile is standalone now, and the shared gateway still serves it for
   *  a moment. */
  | 'gateway-switching'
  /** The gateway's state file cannot be read (`file`). */
  | 'gateway-state'
  /** The default profile's gateway, which serves this profile, connects to
   *  messaging platforms. */
  | 'shared-messengers'
  /** That gateway connects to messaging platforms for another profile. */
  | 'other-messengers'
  /** As in HermesNotReadyReason: what is wrong with the install. */
  | 'no-release'
  | 'updating'
  | 'main-branch'
  | 'desktop-app'
  | 'install-unclear'
  | 'unknown';

/** What the owner should know but that does not stop the bot. */
export type MyHermesNotice =
  /** approvals.mode `smart`: a helper model approves most commands. */
  | { kind: 'approvals-smart' }
  /** Commands that run without asking (command_allowlist). */
  | { kind: 'allowlist'; count: number }
  /** The profile's other MCP servers, which attach to the bot's session. */
  | { kind: 'mcp-servers'; names: string[] };

export interface MyHermesReadiness {
  ready: boolean;
  reason?: MyHermesNotReadyReason;
  version?: string;
  /** The file it is about (`gateway-state`), as the owner writes it. */
  file?: string;
  /** Messaging platforms found on (`messengers`, `gateway-messengers`,
   *  `shared-messengers`; with the profile's name in `other-messengers`). */
  platforms?: string[];
  /** A short, credential-free detail for the owner (English). */
  message?: string;
  notices: MyHermesNotice[];
}

/** One Hermes profile the owner could pick. */
export interface MyHermesProfile {
  /** `default` (`~/.hermes`) or a named profile's id. */
  name: string;
  /** Where it lives, as the owner reads it (`~/.hermes/profiles/coder`). */
  dir: string;
  /** The bot already on it, when one is. */
  usedBy?: { botId: string; name: string };
}

export interface MyHermesStatus {
  /** False on Windows (v1 is macOS and Linux only). */
  supported: boolean;
  profiles: MyHermesProfile[];
  /** The requested profile's readiness, when one was asked for. */
  readiness?: MyHermesReadiness;
}

/** The env names that turn a messaging platform on when set in a Hermes
 *  home's `.env` (Hermes gateway/config.py PLATFORM_TOKEN_ENV_NAMES). wmux
 *  reads only the names in that file, never a value. */
export const HERMES_MESSENGER_TOKEN_ENV: Readonly<Record<string, string>> = {
  TELEGRAM_BOT_TOKEN: 'telegram',
  DISCORD_BOT_TOKEN: 'discord',
  SLACK_BOT_TOKEN: 'slack',
  MATTERMOST_TOKEN: 'mattermost',
  MATRIX_ACCESS_TOKEN: 'matrix',
  WEIXIN_TOKEN: 'weixin',
};

/** `profile`'s folder as the owner reads it. Pure. */
export function myHermesProfileLabel(profile: string): string {
  return profile === 'default' ? '~/.hermes' : `~/.hermes/profiles/${profile}`;
}
