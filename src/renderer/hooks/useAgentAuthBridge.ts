import { useEffect } from 'react';
import { useStore } from '../stores';
import { t } from '../i18n';
import { authConfigEnvKey, type AuthLostEntry } from '../../shared/agentAuthLost';
import { parseWslAuthRef } from '../../shared/wslAccountMark';
import { loginInitialCommand, openTerminalTab } from '../utils/accountLogin';
import { getWorkspaceLeafPanes, type WorkspacePaneOwner } from '../../shared/paneUtils';
import { paneWslSession } from '../terminal/paneForegroundProbe';

// ─── Lost sign-in bridge (N4) ────────────────────────────────────────────────
//
// The single owner of the `agentAuth` IPC subscription, mounted once in
// AppLayout. Mirrors main's entries into the store, keeps one toast with
// [Sign in again] per entry, and after a click waits for the agent's own
// status to say signed in. main drops the entry then, and the toast and the
// sidebar's "Signed out" go with it, and tells the daemon, which continues the
// panes that stopped (daemon/authResume). It also keeps that setting in step.

const AGENT_NAME = { claude: 'Claude Code', codex: 'Codex' } as const;
export const SIGN_IN_POLL_MS = 3_000;
export const SIGN_IN_WAIT_MS = 10 * 60_000;
/** A continue setting the daemon did not take is sent again after this, this many times. */
export const CONTINUE_SETTING_RETRY_MS = 5_000;
export const CONTINUE_SETTING_RETRIES = 5;

/** key → the toast offering [Sign in again] for it. */
const toasts = new Map<string, string>();
/** Keys whose sign-in tab is open and being waited on (no toast meanwhile), with that wait's token.
 *  `untilEntryGoes`: nothing is polled (a WSL home), so the wait ends with the entry. */
const waiting = new Map<string, { token: symbol; untilEntryGoes?: true }>();
/** A sign-in tab whose shell never said the command started is taken as done after this. */
export const SIGN_IN_COMMAND_GRACE_MS = 30_000;

/** Panes whose work went on in another tab (pane → that tab), stashed panes too. */
export function handedOnPanes(workspaces: readonly WorkspacePaneOwner[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const ws of workspaces) {
    for (const pane of getWorkspaceLeafPanes(ws)) {
      for (const s of pane.surfaces) if (s.ptyId && (s.continuedIn || s.handoff)) out[s.ptyId] = s.continuedIn ?? 'handoff';
    }
  }
  return out;
}

/**
 * Whether the sign-in command in its tab has ended, as far as the shell says.
 * A status asked before that may still speak of the old sign-in: whether it
 * reports an expired one as signed out is not documented. A closed tab has ended.
 */
function signInCommandEnded(ptyId: string, seen: { running: boolean }, elapsedMs: number): boolean {
  const state = useStore.getState();
  if (!state.workspaces.some((ws) => getWorkspaceLeafPanes(ws).some((p) => p.surfaces.some((s) => s.ptyId === ptyId)))) return true;
  const running = state.commandRunningByPtyId[ptyId];
  if (running) seen.running = true;
  return running !== true && (seen.running || elapsedMs >= SIGN_IN_COMMAND_GRACE_MS);
}

/** Mirror main's entries: store, then one toast per entry nobody is signing in to yet. */
export function applyAuthLostEntries(entries: readonly AuthLostEntry[]): void {
  const store = useStore.getState();
  store.setAgentAuthLost(entries);
  const live = new Set(entries.map((e) => e.key));
  for (const [key, toastId] of toasts) {
    if (live.has(key)) continue;
    store.dismissToast(toastId);
    toasts.delete(key);
  }
  // A wait that polls goes on: a healthy pane's turn end can take the entry
  // away before the sign-in is done, and the daemon still has to hear of it.
  for (const [key, wait] of waiting) if (wait.untilEntryGoes && !live.has(key)) waiting.delete(key);
  for (const entry of entries) if (!toasts.has(entry.key) && !waiting.has(entry.key)) offerSignIn(entry);
}

function offerSignIn(entry: AuthLostEntry): void {
  if (toasts.has(entry.key)) return;
  const ptyId = entry.ptyIds[0];
  const toastId = useStore.getState().pushToast({
    level: 'warn',
    persist: true,
    message: t('agentAuth.signedOut', { agent: AGENT_NAME[entry.agent] }),
    action: {
      label: t('agentAuth.signInAgain'),
      onClick: () => {
        toasts.delete(entry.key);
        void signInAgain(entry);
      },
    },
    ...(ptyId ? { target: { ptyId } } : {}),
  });
  toasts.set(entry.key, toastId);
}

/**
 * Open a tab running the agent's own sign-in for that account (wmux holds no
 * tokens and picks no sign-in method), then ask main every few seconds until
 * the agent says signed in. On timeout the toast comes back.
 */
export async function signInAgain(
  entry: AuthLostEntry,
  deps: { sleep?: (ms: number) => Promise<void>; now?: () => number } = {},
): Promise<void> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = deps.now ?? Date.now;
  const token = Symbol(entry.key);
  waiting.set(entry.key, { token });
  const mine = () => waiting.get(entry.key)?.token === token;
  let settled = false;
  let keepWaiting = false;
  try {
    const envKey = authConfigEnvKey(entry.agent);
    // A WSL pane on a bound account signed out of that account's Linux home:
    // sign in there, in the same distro, not in the Windows folder.
    const wsl = parseWslAuthRef(entry.configDir);
    // As the Linux user that pane runs as, so the sign-in lands on the home
    // that reported signed out, not the distro default user's (#3549).
    const wslUser = wsl ? await reportedWslUser(entry.ptyIds, wsl.distro) : undefined;
    const tab = await openTerminalTab({
      // The account's own folder, or nothing: never the workspace's bound account,
      // which is not necessarily the one that was signed out.
      plainEnv: true,
      ...(wsl
        ? { env: { [envKey]: wsl.configDir }, wslAccountHomeKey: envKey, shell: 'wsl.exe', wslDistro: wsl.distro, ...(wslUser ? { wslUser } : {}) }
        : entry.configDir ? { env: { [envKey]: entry.configDir }, wslAccountLoginEnvKey: envKey } : {}),
      initialCommand: loginInitialCommand(entry.agent),
      title: t('agentAuth.signInTabTitle', { agent: AGENT_NAME[entry.agent] }),
      cwd: null,
    });
    if (!tab) return;
    // wmux cannot ask about a WSL home's sign-in from Windows, so there is
    // nothing to wait on: the entry (and the sidebar's "Signed out") goes when
    // that pane's agent is next seen to work, and no toast comes back meanwhile:
    // the key stays in `waiting` until then (applyAuthLostEntries drops it with
    // the entry), so another account's report does not bring this toast back.
    if (wsl) {
      settled = true;
      keepWaiting = true;
      if (mine() && stillLost(entry.key)) waiting.set(entry.key, { token, untilEntryGoes: true });
      else keepWaiting = false;
      return;
    }
    const started = now();
    const until = started + SIGN_IN_WAIT_MS;
    const seen = { running: false };
    while (mine() && now() < until) {
      await sleep(SIGN_IN_POLL_MS);
      if (!mine()) return;
      if (!signInCommandEnded(tab.ptyId, seen, now() - started)) continue;
      const state = await window.electronAPI.agentAuth.loginState(entry.key).catch(() => null);
      if (state && (!state.known || state.signedIn === true)) {
        settled = true;
        return;
      }
    }
  } catch {
    // The tab or the check failed: the toast comes back below.
  } finally {
    // Only this wait's own state: a newer one (the entry went and came back) is left alone.
    if (mine() && !keepWaiting) {
      waiting.delete(entry.key);
      if (!settled && stillLost(entry.key)) offerSignIn(entry);
    }
  }
}

/**
 * The Linux user the entry's WSL panes run as in `distro`, from the daemon's
 * session list: the first pane still listed there. Undefined when none is (the
 * tab then runs as the distro starts, as before).
 */
async function reportedWslUser(ptyIds: readonly string[], distro: string): Promise<string | undefined> {
  const pty = window.electronAPI?.pty;
  if (!pty?.list) return undefined;
  for (const ptyId of ptyIds) {
    const session = await paneWslSession(ptyId, pty);
    if (session.user && session.distro?.toLowerCase() === distro.toLowerCase()) return session.user;
  }
  return undefined;
}

function stillLost(key: string): boolean {
  return useStore.getState().agentAuthLost.some((e) => e.key === key);
}

/** Test seam: forget the module's toasts and waits. */
export function resetAgentAuthBridgeForTests(): void {
  toasts.clear();
  waiting.clear();
}

export function useAgentAuthBridge(): void {
  useEffect(() => {
    const api = window.electronAPI?.agentAuth;
    if (!api) return;
    let alive = true;
    let changed = false;
    // A list that answers after a change was pushed is older than that change.
    void api.list().then((entries) => { if (alive && !changed) applyAuthLostEntries(entries); }).catch(() => undefined);
    const off = api.onChanged((entries) => {
      changed = true;
      applyAuthLostEntries(entries);
    });
    // "Continue after ... you sign in again": one switch in the daemon, and the
    // panes it must leave alone. Sent whole on connect and at every change. Never
    // a pane's usage-limit hold: that keeps the choice made for it.
    // One call at a time, always with the latest state. One the daemon did not
    // take (refused, not connected) is sent again a few times; the next change
    // or connect starts over.
    let taken = '';
    let tried = '';
    let tries = 0;
    let sending = false;
    let connection = 0;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const send = async (): Promise<void> => {
      const state = useStore.getState();
      if (!alive || sending || !state.sessionSettingsLoaded) return;
      const setting = { on: state.usageLimitAutoResume, handedOn: handedOnPanes(state.workspaces) };
      const json = JSON.stringify(setting);
      if (json === taken) return;
      if (json !== tried) tries = 0;
      else if (retry !== undefined || tries > CONTINUE_SETTING_RETRIES) return;
      clearTimeout(retry);
      retry = undefined;
      tried = json;
      tries += 1;
      sending = true;
      const to = connection;
      const ok = await api.setContinue(setting).then((r) => r.ok, () => false);
      sending = false;
      if (to !== connection) return send(); // answered by a daemon that is gone
      if (ok) {
        taken = json;
        return send(); // what changed meanwhile
      }
      taken = ''; // it may have been applied all the same
      if (!alive || tries > CONTINUE_SETTING_RETRIES) return send();
      retry = setTimeout(() => { retry = undefined; void send(); }, CONTINUE_SETTING_RETRY_MS);
      return send();
    };
    void send();
    const offConnected = window.electronAPI.daemon?.onConnected?.(() => {
      connection += 1;
      taken = '';
      tried = '';
      void send();
    });
    const offStore = useStore.subscribe((state, prev) => {
      if (state.workspaces !== prev.workspaces || state.usageLimitAutoResume !== prev.usageLimitAutoResume
        || state.sessionSettingsLoaded !== prev.sessionSettingsLoaded) void send();
    });
    return () => {
      alive = false;
      clearTimeout(retry);
      off();
      offConnected?.();
      offStore();
    };
  }, []);
}
