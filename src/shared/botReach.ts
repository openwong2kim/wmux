// Adapted from stablyai/orca@0d01757c8 (src/shared/bots/bot-access-reach.ts, src/shared/bots/bot-access-copy.ts), MIT
//
// ─── What ticking a connection lets a bot reach ────────────────────────────
//
// One owner for the words a bot's Connections tick shows before it acts:
// what the connection reaches through the bot's workers, how far that goes
// (a tier), and what the owner can change to narrow it. Pure, and built only
// from what the connection record itself says: never from tool names (a
// name does not say whether a tool reads or writes), never from runtime
// state (main gates signed-in connections per turn, workerGateway.ts).
// An open-ended tool list counts as reaching far unless it is a shipped
// read-only preset this can vouch for; tools the owner picked one by one
// are their own choice, and a picked write tool of a shipped preset is
// known to write.
//
// Ordinary terminal access (connectorAccess.ts) is left out: it is a grant
// of its own, independent of which bots a connection reaches.
//
// Each line maps to a copy id; the renderer words it from the i18n key
// `botReach.<id>` with the values the line carries.

import type { Connector } from './botConnector';
import { CONNECTOR_SERVICES, isSignInService } from './connectorServices';
import {
  FILESYSTEM_MCP_PACKAGE,
  FILESYSTEM_WRITE_TOOLS,
  GITHUB_MCP_URL,
  GITHUB_WRITE_TOOLS,
} from './botConnectorPresets';

/** The connection fields reach is read from. */
export type ReachConnector = Pick<Connector, 'transport' | 'stdio' | 'remote' | 'secrets' | 'tools' | 'preset' | 'scope'>;

export type BotReachLine =
  /** stdio: a program on this computer, run as the owner, outside the
   *  workers' command sandbox. */
  | { kind: 'program' }
  /** http/sse: what the worker sends goes to this host. */
  | { kind: 'network'; host: string }
  /** It holds stored keys and acts with them. */
  | { kind: 'key'; count: number }
  /** A catalogue service the owner signed in to: it acts as them there. */
  | { kind: 'signed-in'; serviceId: string; service: string }
  /** `open`: every tool but the blocked ones, so tools the server adds later
   *  too; `listed`: only the `count` tools the owner picked; `none`: none
   *  picked yet, so it reaches nothing. */
  | { kind: 'tools'; tools: 'open' | 'listed' | 'none'; count: number }
  /** Every bot gets it, not only this one. */
  | { kind: 'every-bot' };

/** `none`: no tool picked, it reaches nothing yet. `high`: it can act far
 *  as the owner, or this cannot tell how far. `medium`: the rest. */
export type BotReachTier = 'none' | 'medium' | 'high';

/** Signed-in services that read and send the owner's messages. */
const MESSAGING_SERVICES: ReadonlySet<string> = new Set(['gmail', 'google-chat', 'slack']);

/** The catalogue service a signed-in connection is, or null. */
function signedInService(c: ReachConnector): { id: string; name: string } | null {
  if (!isSignInService(c)) return null;
  const service = CONNECTOR_SERVICES.find((s) => s.url === c.remote?.url);
  return service ? { id: service.id, name: service.name } : null;
}

function hostOf(url: string | undefined): string {
  try {
    return url ? new URL(url).host : '';
  } catch {
    return '';
  }
}

/** npx as `commandRefusal` leaves it and main resolves it: a bare name or
 *  an absolute path, `.cmd`/`.exe` on Windows. */
function isNpx(command: string): boolean {
  return /^npx(\.(cmd|exe))?$/i.test(command.split(/[\\/]/).pop() ?? '');
}

/** A shipped preset still as shipped (its server unchanged), and whether
 *  every one of that preset's write tools is kept from workers (blocked, or
 *  not picked); null for a custom connection or a preset whose server was
 *  changed. The preset id alone is a display label, so the server is checked
 *  too. */
function presetWrites(c: ReachConnector): { blocked: boolean } | null {
  let writes: readonly string[];
  if (c.preset === 'github' && c.transport === 'http' && c.remote?.url === GITHUB_MCP_URL) writes = GITHUB_WRITE_TOOLS;
  else if (c.preset === 'filesystem' && c.transport === 'stdio' && c.stdio && isNpx(c.stdio.command)
    && c.stdio.args[0] === '-y' && c.stdio.args[1] === FILESYSTEM_MCP_PACKAGE) writes = FILESYSTEM_WRITE_TOOLS;
  else return null;
  if (c.tools.mode === 'all') {
    const blocked = new Set(c.tools.blocked);
    return { blocked: writes.every((tool) => blocked.has(tool)) };
  }
  const allowed = new Set(c.tools.allowed);
  return { blocked: !writes.some((tool) => allowed.has(tool)) };
}

function toolsLine(c: ReachConnector): Extract<BotReachLine, { kind: 'tools' }> {
  if (c.tools.mode === 'all') return { kind: 'tools', tools: 'open', count: 0 };
  const count = c.tools.allowed.length;
  return { kind: 'tools', tools: count === 0 ? 'none' : 'listed', count };
}

/** What ticking `c` lets a bot's workers reach, in order: where it runs,
 *  whose account it acts with, which tools, and who else gets it. For the
 *  connections a bot's Connections list shows (profileConnections), whose
 *  every-bot ones may still be switched off for some bots. Pure. */
export function connectorReach(c: ReachConnector): BotReachLine[] {
  const lines: BotReachLine[] = [];
  if (c.transport === 'stdio') lines.push({ kind: 'program' });
  else lines.push({ kind: 'network', host: hostOf(c.remote?.url) });
  const service = signedInService(c);
  if (service) lines.push({ kind: 'signed-in', serviceId: service.id, service: service.name });
  else if (c.secrets.length > 0) lines.push({ kind: 'key', count: c.secrets.length });
  lines.push(toolsLine(c));
  if (c.scope.kind === 'all') lines.push({ kind: 'every-bot' });
  return lines;
}

/** How far `c` reaches. High when its tools are open-ended (unless it is a
 *  shipped read-only preset with every write tool still blocked), when a
 *  shipped preset's write tool was picked, when a local program holds a
 *  key, or when it is a signed-in messaging service. Pure. */
export function connectorReachTier(c: ReachConnector): BotReachTier {
  const tools = toolsLine(c);
  if (tools.tools === 'none') return 'none';
  const preset = presetWrites(c);
  if (tools.tools === 'open' && !preset?.blocked) return 'high';
  if (preset && !preset.blocked) return 'high';
  if (c.transport === 'stdio' && c.secrets.length > 0) return 'high';
  const service = signedInService(c);
  if (service && MESSAGING_SERVICES.has(service.id)) return 'high';
  return 'medium';
}

/** The tick's confirm: its tone and one row per reach line, at most four
 *  (one per kind of question connectorReach answers, so none is dropped). */
export function connectorReachConfirm(c: ReachConnector): { tone: BotReachTier; rows: BotReachLine[] } {
  return { tone: connectorReachTier(c), rows: connectorReach(c) };
}

/** `pick-tools`: pick the tools instead of all but the blocked ones.
 *  `restore-blocked-writes`: keep the preset's write tools from workers
 *  again (block them, or unpick them).
 *  `only-this-bot`: give it to the bots picked instead of every bot. */
export type BotReachFix = 'pick-tools' | 'restore-blocked-writes' | 'only-this-bot';

export type BotReachAdvice = {
  /** The connection reaches far (tier high). */
  open: boolean;
  fixes: BotReachFix[];
};

/** Advice only once the connection reaches far, each fix only where it
 *  narrows something this connection has. `open` with no fix is a reach the
 *  connection has by what it is (a signed-in mailbox, a program holding a
 *  key): the surface says so instead of offering a change. Pure. */
export function connectorReachAdvice(c: ReachConnector): BotReachAdvice {
  if (connectorReachTier(c) !== 'high') return { open: false, fixes: [] };
  const fixes: BotReachFix[] = [];
  const preset = presetWrites(c);
  if (c.tools.mode === 'all' && !preset?.blocked) fixes.push('pick-tools');
  if (preset && !preset.blocked) fixes.push('restore-blocked-writes');
  if (c.scope.kind === 'all') fixes.push('only-this-bot');
  return { open: true, fixes };
}

export type BotReachCopyId =
  | 'reachProgram'
  | 'reachNetwork'
  | 'reachKey'
  | 'reachSignedIn'
  | 'reachToolsOpen'
  | 'reachToolsListed'
  | 'reachToolsNone'
  | 'reachEveryBot'
  | 'fixPickTools'
  | 'fixRestoreBlockedWrites'
  | 'fixOnlyThisBot';

export const BOT_REACH_FIX_COPY: Record<BotReachFix, BotReachCopyId> = {
  'pick-tools': 'fixPickTools',
  'restore-blocked-writes': 'fixRestoreBlockedWrites',
  'only-this-bot': 'fixOnlyThisBot',
};

/** One reach line as an i18n key under `botReach.` and the values it fills. */
export function botReachLineCopy(line: BotReachLine): { id: BotReachCopyId; values: Record<string, string | number> } {
  switch (line.kind) {
    case 'program':
      return { id: 'reachProgram', values: {} };
    case 'network':
      return { id: 'reachNetwork', values: { host: line.host } };
    case 'key':
      return { id: 'reachKey', values: { count: line.count } };
    case 'signed-in':
      return { id: 'reachSignedIn', values: { service: line.service } };
    case 'tools':
      return line.tools === 'open'
        ? { id: 'reachToolsOpen', values: {} }
        : line.tools === 'listed'
          ? { id: 'reachToolsListed', values: { count: line.count } }
          : { id: 'reachToolsNone', values: {} };
    case 'every-bot':
      return { id: 'reachEveryBot', values: {} };
  }
}

// ─── What letting someone ask a bot lets them reach ────────────────────────
//
// The confirm Allow… shows before a person may wake a bot with their issues
// and PRs (shared/botAskers.ts). Each row is what such a wake can do in
// wmux, read from the gates that hold for any turn an issue or a PR started:
// it is never attended, so it runs no commands and edits no files, and its
// conversation stays marked until the owner starts a new one
// (conversationMarks.ts); it can start workers and give them any stored key
// and this bot's key-based connections, never a signed-in one
// (fanout.rpc.ts, connectors/workerGateway.ts); a public act it asks for
// waits for the owner every time (approvals.ts). Words only: the tier is
// said, never painted.

/** What the confirm is computed from: counts, never names or values. */
export interface AskerGrantFacts {
  identity: string;
  repoKey: string;
  /** Keys the owner stored (any of them can be named for a worker). */
  storedKeys: number;
  /** This bot's connections that act with a stored key. */
  keyConnections: number;
  /** Other bots of the workspace it can hand work to. */
  otherBots: number;
  /** The bot is set to only the owner: Allow switches it to `these`. */
  onlyMe: boolean;
}

export type AskerGrantRow =
  | { kind: 'scope'; identity: string; repoKey: string }
  | { kind: 'commands' }
  | { kind: 'workers'; keys: number; connections: number }
  | { kind: 'public' }
  | { kind: 'handoff'; bots: number }
  | { kind: 'switch'; identity: string };

/** `high` when its workers can be given keys; `medium` otherwise. */
export type AskerGrantTier = 'medium' | 'high';

/** The confirm's tier and rows, in order. Pure. */
export function askerGrantConfirm(f: AskerGrantFacts): { tier: AskerGrantTier; rows: AskerGrantRow[] } {
  const rows: AskerGrantRow[] = [
    { kind: 'scope', identity: f.identity, repoKey: f.repoKey },
    { kind: 'commands' },
    { kind: 'workers', keys: f.storedKeys, connections: f.keyConnections },
    { kind: 'public' },
  ];
  if (f.otherBots > 0) rows.push({ kind: 'handoff', bots: f.otherBots });
  if (f.onlyMe) rows.push({ kind: 'switch', identity: f.identity });
  return { tier: f.storedKeys > 0 || f.keyConnections > 0 ? 'high' : 'medium', rows };
}

/** `remove-keys`: remove stored keys no longer needed. `untick-connections`:
 *  take this bot's key-based connections away. */
export type AskerGrantFix = 'remove-keys' | 'untick-connections';

/** What would narrow a high reach, each only where it applies. Pure. */
export function askerGrantAdvice(f: AskerGrantFacts): AskerGrantFix[] {
  const fixes: AskerGrantFix[] = [];
  if (f.storedKeys > 0) fixes.push('remove-keys');
  if (f.keyConnections > 0) fixes.push('untick-connections');
  return fixes;
}

/** One row as an i18n key under `botReach.asker.` and the values it fills. */
export function askerGrantRowCopy(row: AskerGrantRow): { id: string; values: Record<string, string | number> } {
  switch (row.kind) {
    case 'scope':
      return { id: 'rowScope', values: { identity: row.identity, repo: row.repoKey } };
    case 'commands':
      return { id: 'rowCommands', values: {} };
    case 'workers':
      return row.keys === 0 && row.connections === 0
        ? { id: 'rowWorkersNoKeys', values: {} }
        : { id: 'rowWorkers', values: { keys: row.keys, connections: row.connections } };
    case 'public':
      return { id: 'rowPublic', values: {} };
    case 'handoff':
      return { id: 'rowHandoff', values: { count: row.bots } };
    case 'switch':
      return { id: 'rowSwitch', values: { identity: row.identity } };
  }
}
