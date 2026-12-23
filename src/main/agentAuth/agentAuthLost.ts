// N4 — the desktop side of "an agent lost its sign-in" (shared/agentAuthLost).
// The daemon reports per pane; this folds the reports into one entry per agent
// and account, raises one notification when an entry appears, and keeps the
// renderer's copy (its toast and the sidebar's "Signed out") in step. An entry
// goes when the account is seen to work again: any pane or run of it finished a
// confirmed turn or its status said signed in (daemon), or the renderer's
// [Sign in again] saw the agent's status say signed in. The board is app
// memory and the daemon outlives the app, so on each connection main asks the
// daemon which panes are still signed out and fills the board, silently.

import { ipcMain, type BrowserWindow } from 'electron';
import { IPC } from '../../shared/constants';
import {
  authConfigEnvKey,
  authLostKey,
  isWindowsReadableAccount,
  parseAgentAuthLost,
  parseAuthAccount,
  parseContinueAfterSignIn,
  type AgentAuthLost,
  type AuthLostEntry,
  type SignedOutAccount,
} from '../../shared/agentAuthLost';
import { withFreshWindowsPath } from '../../shared/windowsPathEnv';
import { AgentSetupDetector } from '../firstRun/AgentSetupDetector';
import { broadcastMetadataUpdate, getLastBroadcastAgentStatus } from '../ipc/handlers/metadata.handler';
import { dispatchNotification } from '../notification/dispatchNotification';
import type { DaemonClient } from '../DaemonClient';
import { getAccountStore } from '../account/accountStore';
import { getWslAccountState, type WslAccountState } from '../account/wslAccountState';
import { canonicalAccountFolder } from '../../shared/wslAccountHome';
import { parseWslAuthRef } from '../../shared/wslAccountMark';
import { validWslTarget } from '../../shared/wslTarget';

const AGENT_NAME = { claude: 'Claude Code', codex: 'Codex' } as const;

/** An account the daemon reported: what a status check needs. */
export type KnownAccount = Pick<AuthLostEntry, 'key' | 'agent' | 'configDir'>;

/** The entries, keyed by agent and account. Pure, so the rules are testable without Electron. */
export class AuthLostBoard {
  private readonly entries = new Map<string, AuthLostEntry>();
  /** Bumped on every report, so a status check that started before one cannot clear it. */
  private readonly generations = new Map<string, number>();
  /** Every account ever reported: a sign-in someone waits on is still asked about after its entry went. */
  private readonly known = new Map<string, KnownAccount>();

  /** Restored panes whose failed turn the daemon still shows as an error, with their agent's name. */
  readonly restoredErrors = new Map<string, string>();
  /** Restores whose question to the daemon is out, each with what was seen since it was asked. */
  private readonly restores = new Set<{ worked: Set<string>; gone: Set<string> }>();

  /**
   * Fill in the panes the daemon already knew as signed out; answers the panes
   * that were new to the board. What happened while the question was out is newer than
   * its answer: an account seen to work stays cleared, a closed pane stays out.
   */
  async restore(ask: () => Promise<readonly SignedOutAccount[]>): Promise<string[]> {
    const since = { worked: new Set<string>(), gone: new Set<string>() };
    this.restores.add(since);
    try {
      const restored: string[] = [];
      for (const { agent, configDir, sessionIds } of await ask()) {
        const key = authLostKey(agent, configDir);
        const ptyIds = sessionIds.filter((id) => !since.gone.has(id));
        if (since.worked.has(key) || ptyIds.length === 0) continue;
        this.known.set(key, { key, agent, configDir });
        const entry = this.entries.get(key) ?? { key, agent, configDir, ptyIds: [] };
        const added = ptyIds.filter((id) => !entry.ptyIds.includes(id));
        if (added.length === 0) continue;
        entry.ptyIds.push(...added);
        this.entries.set(key, entry);
        restored.push(...added);
      }
      return restored;
    } finally {
      this.restores.delete(since);
    }
  }

  /** Record a report; true when it opened a new entry (the one that gets a notification). */
  report(ptyId: string, lost: AgentAuthLost): boolean {
    const key = authLostKey(lost.agent, lost.configDir);
    this.generations.set(key, (this.generations.get(key) ?? 0) + 1);
    this.known.set(key, { key, agent: lost.agent, configDir: lost.configDir });
    const entry = this.entries.get(key);
    if (entry) {
      if (ptyId && !entry.ptyIds.includes(ptyId)) entry.ptyIds.push(ptyId);
      return false;
    }
    this.entries.set(key, { key, agent: lost.agent, configDir: lost.configDir, ptyIds: ptyId ? [ptyId] : [] });
    return true;
  }

  /** The agent and account was seen to work: its entry goes, whichever pane or run reported it. */
  accountWorks(agent: AuthLostEntry['agent'], configDir: string | null): boolean {
    return this.clear(authLostKey(agent, configDir));
  }

  generation(key: string): number {
    return this.generations.get(key) ?? 0;
  }

  /** A pane closed: it stops being one of the entry's panes; the entry stays. */
  forgetPane(ptyId: string): boolean {
    for (const r of this.restores) r.gone.add(ptyId);
    let changed = false;
    for (const entry of this.entries.values()) {
      const at = entry.ptyIds.indexOf(ptyId);
      if (at !== -1) {
        entry.ptyIds.splice(at, 1);
        changed = true;
      }
    }
    return changed;
  }

  clear(key: string): boolean {
    for (const r of this.restores) r.worked.add(key);
    return this.entries.delete(key);
  }

  get(key: string): AuthLostEntry | undefined {
    return this.entries.get(key);
  }

  account(key: string): KnownAccount | undefined {
    return this.known.get(key);
  }

  /** Whether an entry still names this pane: not closed, and its account not seen to work. */
  holds(ptyId: string): boolean {
    return [...this.entries.values()].some((e) => e.ptyIds.includes(ptyId));
  }

  list(): AuthLostEntry[] {
    return [...this.entries.values()].map((e) => ({ ...e, ptyIds: [...e.ptyIds] }));
  }
}

/**
 * A WSL home's sign-in evidence (the daemon sends the pane's target only for a
 * hook whose transcript lies under that home, daemon/wslAuthEvidence.ts):
 * recorded for the account whose folder the sign-in key names, in that
 * distro as that user (wslAccountState.ts).
 */
export function noteWslHomeAuth(
  wsl: unknown,
  account: { agent: string; configDir: string | null } | null,
  signedIn: boolean,
  deps: { accounts?: () => ReadonlyArray<{ id: string; vendor: string; configDir: string }>; state?: Pick<WslAccountState, 'noteAuth'> } = {},
): void {
  if (!account || !validWslTarget(wsl)) return;
  const ref = parseWslAuthRef(account.configDir);
  if (!ref || ref.distro.toLowerCase() !== wsl.distribution.toLowerCase()) return;
  const folder = canonicalAccountFolder(ref.configDir);
  const accounts = deps.accounts ?? (() => getAccountStore().listAccounts());
  const state = deps.state ?? getWslAccountState();
  for (const a of accounts()) {
    if (a.vendor === account.agent && canonicalAccountFolder(a.configDir) === folder) state.noteAuth(a.id, wsl, signedIn);
  }
}

/**
 * The env an entry's status check runs with: a copy of `base` (main's own
 * environment is never written to) naming the entry's account folder, or
 * none at all for the agent's default account, so an inherited one is out.
 */
export function loginProbeEnv(entry: Pick<AuthLostEntry, 'agent' | 'configDir'>, base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  const envKey = authConfigEnvKey(entry.agent);
  if (entry.configDir) env[envKey] = entry.configDir;
  else delete env[envKey];
  return env;
}

/**
 * [Sign in again]'s check: the agent's own status for an account the board was
 * told of. Signed in drops its entry (`cleared`). A healthy pane's turn end can
 * have dropped it first, and the sign-in being waited on must still be seen. A
 * key never reported is not probed, so the renderer can only ask about accounts
 * the daemon named. A loss reported while the status ran makes a yes worthless:
 * `signedIn` is null then. A
 * WSL account home is not probed either: the Windows status command would read
 * the Windows folder, another sign-in. Its entry goes when that pane's agent is
 * seen to work (the daemon's report), and the wait ends then or times out.
 */
export async function answerLoginState(
  board: AuthLostBoard,
  key: unknown,
  loginState: (entry: KnownAccount) => Promise<boolean | null>,
): Promise<{ known: false } | { known: true; signedIn: boolean | null; cleared: boolean }> {
  const entry = typeof key === 'string' ? board.account(key) : undefined;
  if (!entry) return { known: false };
  if (!isWindowsReadableAccount(entry.configDir)) return { known: true, signedIn: null, cleared: false };
  const started = board.generation(entry.key);
  const signedIn = await loginState(entry).catch(() => null);
  // A newer report arrived while the status ran: that loss stands.
  if (signedIn === true && board.generation(entry.key) !== started) return { known: true, signedIn: null, cleared: false };
  return { known: true, signedIn, cleared: signedIn === true && board.clear(entry.key) };
}

/**
 * One board for the life of the app. The handlers are registered again on
 * every daemon reconnect (registerAllHandlers); a loss seen before the
 * reconnect is still a loss, so it must not start empty then.
 */
const appBoard = new AuthLostBoard();

export function registerAgentAuthHandlers(
  daemonClient: DaemonClient | undefined,
  getWindow: () => BrowserWindow | null,
  deps: { loginState?: (entry: KnownAccount) => Promise<boolean | null>; board?: AuthLostBoard } = {},
): () => void {
  const board = deps.board ?? appBoard;
  const loginState = deps.loginState
    ?? ((entry: KnownAccount) => new AgentSetupDetector().loginState(entry.agent, loginProbeEnv(entry, withFreshWindowsPath(process.env))));
  const publish = (): void => {
    const win = getWindow();
    if (win && !win.isDestroyed()) win.webContents.send(IPC.AGENT_AUTH_LOST_CHANGED, board.list());
  };

  // The failed turn's error mark, for the panes a restore brought back: the
  // window keeps statuses in memory only, so a restarted app shows none. Only
  // an error, and only while nothing live was sent for the pane.
  const sendError = (ptyId: string, agentName: string): void =>
    broadcastMetadataUpdate(getWindow(), { ptyId, agentStatus: 'error', ...(agentName ? { agentName } : {}) });
  const restoreErrors = async (client: DaemonClient, ptyIds: readonly string[]): Promise<void> => {
    await Promise.all(ptyIds.map(async (ptyId) => {
      const state = await client.getAgentState(ptyId);
      if (state?.agentStatus !== 'error' || getLastBroadcastAgentStatus(ptyId) !== undefined || !board.holds(ptyId)) return;
      board.restoredErrors.set(ptyId, state.agentName ?? '');
      sendError(ptyId, state.agentName ?? '');
    }));
  };

  const onAuthLost = (payload: { sessionId: string; lost?: unknown; works?: unknown; wsl?: unknown }): void => {
    const works = parseAuthAccount(payload.works);
    noteWslHomeAuth(payload.wsl, works ?? parseAgentAuthLost(payload.lost), works !== null);
    if (works) {
      if (board.accountWorks(works.agent, works.configDir)) publish();
      return;
    }
    const lost = parseAgentAuthLost(payload.lost);
    if (!lost) return;
    if (board.report(payload.sessionId, lost)) {
      const name = AGENT_NAME[lost.agent];
      dispatchNotification(getWindow(), payload.sessionId || null, {
        type: 'warning',
        title: `${name} is signed out`,
        body: lost.origin === 'schedule'
          ? `A scheduled run was not started. Sign in to ${name} again to run it.`
          : `${name} cannot run until you sign in again.`,
        category: 'system',
      }, { ptyId: payload.sessionId || null });
    }
    publish();
  };
  const onGone = (payload: { sessionId: string }): void => {
    if (board.forgetPane(payload.sessionId)) publish();
  };

  ipcMain.removeHandler(IPC.AGENT_AUTH_LOST_LIST);
  ipcMain.handle(IPC.AGENT_AUTH_LOST_LIST, () => {
    // The window asks as it mounts, so a mark sent before that reached nobody.
    for (const [ptyId, agentName] of board.restoredErrors) {
      if (board.holds(ptyId) && getLastBroadcastAgentStatus(ptyId) === 'error') sendError(ptyId, agentName);
    }
    return board.list();
  });
  // Only an entry the daemon reported can be asked about or cleared: the
  // renderer names a key, never a folder, so it cannot point a probe anywhere.
  ipcMain.removeHandler(IPC.AGENT_AUTH_LOGIN_STATE);
  ipcMain.handle(IPC.AGENT_AUTH_LOGIN_STATE, async (_event, key: unknown) => {
    const account = typeof key === 'string' ? board.account(key) : undefined;
    const answer = await answerLoginState(board, key, loginState);
    if (!answer.known) return answer;
    if (answer.cleared) publish();
    // Whatever became of the entry: the daemon waits for this sign-in. Not
    // taken (no connection, a refusal): no yes yet, so the wait asks again.
    if (account && answer.signedIn === true
      && (await daemonClient?.noteAgentSignedIn({ agent: account.agent, configDir: account.configDir })) === false) {
      return { known: true as const, signedIn: null };
    }
    return { known: true as const, signedIn: answer.signedIn };
  });

  // The setting. Its own call: a pane's usage-limit hold keeps the choice made for it.
  ipcMain.removeHandler(IPC.AGENT_AUTH_SET_CONTINUE);
  ipcMain.handle(IPC.AGENT_AUTH_SET_CONTINUE, async (_event, raw: unknown) => {
    const state = parseContinueAfterSignIn(raw);
    return { ok: state !== null && (await daemonClient?.setContinueAfterSignIn(state)) === true };
  });

  // The renderer's copy is brought back in step with the board on every registration.
  publish();
  if (daemonClient) {
    daemonClient.on('agent:authLost', onAuthLost);
    daemonClient.on('session:died', onGone);
    daemonClient.on('session:destroyed', onGone);
    // After the listeners, so nothing falls between the answer and the first
    // event. No notification, also for a loss from while the app was closed:
    // the window's own notice shows both.
    void board.restore(() => daemonClient.listSignedOutAccounts())
      .then((restored) => {
        if (restored.length === 0) return undefined;
        publish();
        return restoreErrors(daemonClient, restored);
      })
      .catch((err: unknown) => console.warn('[agentAuth] signed-out panes not restored:', err));
  }

  return () => {
    ipcMain.removeHandler(IPC.AGENT_AUTH_LOST_LIST);
    ipcMain.removeHandler(IPC.AGENT_AUTH_LOGIN_STATE);
    ipcMain.removeHandler(IPC.AGENT_AUTH_SET_CONTINUE);
    if (daemonClient) {
      daemonClient.removeListener('agent:authLost', onAuthLost);
      daemonClient.removeListener('session:died', onGone);
      daemonClient.removeListener('session:destroyed', onGone);
    }
  };
}
