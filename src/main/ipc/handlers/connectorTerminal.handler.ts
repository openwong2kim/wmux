import path from 'node:path';
import { getWmuxDir } from '../../../daemon/config';
import { createTerminalLaunch } from '../../connectors/terminalLaunch';
import { agentRow } from '../../../shared/agentIdentity';
import { ipcMain, type BrowserWindow } from 'electron';
import { connectorKeyRefusal } from '../../factory/vaultAccess';
import { onVaultLocked } from '../../factory/vaultLock';
import { CONNECTOR_TERMINAL_IPC, type ConnectorTerminalResult } from '../../../shared/connectorTerminal';
import { CONNECTOR_ID_RE, connectorLeaseKey } from '../../../shared/botConnector';
import { getConnectorStore, onConnectorLibraryChanged } from '../../factory/connectorStore';
import { getSecretStore } from '../../factory/secretStore';
import type { ConnectorOAuth } from '../../connectors/connectorOAuth';
import type { createTerminalGateway } from '../../connectors/terminalGateway';
import { isMainWindowSender } from '../mainWindowSender';
import { wrapHandler } from '../wrapHandler';
import type { DaemonClient } from '../../DaemonClient';
import { noteAppPane } from '../../connectors/appPanes';
import { bindTerminalSession, terminalContext } from '../../connectors/terminalSession';

export function registerConnectorTerminalHandlers(getWindow: () => BrowserWindow | null, source: ConnectorOAuth | (() => Promise<ConnectorOAuth>), getDaemon: () => DaemonClient | null = () => null): () => void {
  // Each open lease's close, with the check a library change makes: it ends
  // when its own connection changed or its terminal lost access, not when
  // another connection, or who else gets this one, did.
  const leases = new Map<() => void, () => void>();
  const closeAll = () => { for (const close of [...leases.keys()]) close(); };
  const unsubscribeLibrary = onConnectorLibraryChanged(() => { for (const check of [...leases.values()]) check(); });
  // The leases that use a key or a sign-in: Lock all closes them.
  const keyed = new Set<() => void>();
  const offLock = onVaultLocked(() => { for (const close of [...keyed]) close(); });
  let pending = 0; let disposed = false;
  ipcMain.removeHandler(`${CONNECTOR_TERMINAL_IPC}:targets`);
  ipcMain.handle(`${CONNECTOR_TERMINAL_IPC}:targets`, wrapHandler(`${CONNECTOR_TERMINAL_IPC}:targets`, async (event) => {
    if (!isMainWindowSender(event, getWindow()) || disposed) return null;
    try { return await terminalContext(getWindow); } catch { return null; }
  }));
  ipcMain.removeHandler(CONNECTOR_TERMINAL_IPC);
  ipcMain.handle(CONNECTOR_TERMINAL_IPC, wrapHandler(CONNECTOR_TERMINAL_IPC, async (event, id: unknown, agent: unknown, ptyId: unknown): Promise<ConnectorTerminalResult> => {
    if (!isMainWindowSender(event, getWindow()) || disposed || process.platform === 'win32' || typeof id !== 'string' || !CONNECTOR_ID_RE.test(id)
      || typeof ptyId !== 'string' || ptyId.length > 128 || !ptyId.startsWith('daemon-')
      || (typeof agent !== 'string' || !agentRow(agent)?.connectorLaunch) || leases.size + pending >= 8) return { ok: false };
    pending++;
    let launch: ReturnType<typeof createTerminalLaunch> | undefined;
    let gateway: Awaited<ReturnType<typeof createTerminalGateway>> | undefined;
    try {
      const selected = getConnectorStore()?.get(id);
      if (!selected?.enabled || selected.transport !== 'http' || (selected.tools.mode === 'listed' && !selected.tools.allowed.length)) return { ok: false };
      const session = await bindTerminalSession(id, ptyId, getWindow, getDaemon);
      const oauth = typeof source === 'function' ? await source() : source;
      const { createTerminalGateway } = await import('../../connectors/terminalGateway');
      const leaseKey = connectorLeaseKey(selected);
      const changed = () => connectorLeaseKey(getConnectorStore()?.get(id)) !== leaseKey;
      // One line for the lease; every request then asks the rules again.
      const signedInAt = oauth.status(id).status;
      const signedIn = signedInAt === 'authorized' || signedInAt === 'expired';
      const keys = selected.secrets.length || signedIn
        ? getSecretStore()?.release(
          { names: [], connectionNames: selected.secrets.map((s) => s.secret) },
          { actor: 'owner', purpose: 'terminal', ...(signedIn ? { signIns: [selected.name] } : {}) },
        )
        : { ok: true as const, again: (): Record<string, string> => ({}) };
      if (!keys) return { ok: false, reason: 'missing-key' };
      if (!keys.ok) return { ok: false, reason: connectorKeyRefusal(keys.refusal.code) };
      const headers = async () => {
        if (changed()) throw new Error('Connection changed');
        const env = keys.again();
        if (!env) throw new Error('Key refused');
        const result = { ...selected.remote?.headers };
        for (const key of selected.secrets) if (key.as === 'header') result[key.header] = key.scheme === 'bearer' ? `Bearer ${env[key.secret]}` : env[key.secret];
        const status = oauth.status(id).status;
        if (status === 'authorizing' || status === 'confirm') throw new Error('Authorization pending');
        if (status === 'authorized' || status === 'expired') {
          // A sign-in finished since the lease opened is not in its line.
          if (!signedIn) throw new Error('Signed in since');
          const token = await oauth.accessToken(id);
          if (token) result.Authorization = `Bearer ${token}`;
        }
        return result;
      };
      await headers();
      let markUsed = () => { /* installed before the agent can use the lease */ };
      gateway = await createTerminalGateway({ getConnector: () => getConnectorStore()?.get(id) ?? undefined, headers, authorizationRevision: () => oauth.revision(id), authorize: async () => { await session.authorize(); markUsed(); } });
      if (disposed) throw new Error('Closed');
      launch = createTerminalLaunch(path.join(getWmuxDir(), 'connector-launches'), agent, id, gateway.url, gateway.token);
      const launchFile = launch;
      const lease = gateway;
      let stopWatching = () => { /* watcher is installed before launch */ };
      let expiry = setTimeout(() => release(), 120_000); expiry.unref();
      let released = false;
      const release = () => { if (released) return; released = true; keyed.delete(release); clearTimeout(expiry); stopWatching(); lease.close(); leases.delete(release); try { launchFile.close(); } catch { /* expired credentials no longer authorize */ } };
      leases.set(release, () => { if (changed()) release(); else void session.authorize().catch(release); });
      if (selected.secrets.length || signedIn) keyed.add(release);
      let used = false;
      markUsed = () => { if (used || released) return; used = true; clearTimeout(expiry); expiry = setTimeout(release, 3600_000); expiry.unref(); };
      stopWatching = session.watch(release);
      try {
        await session.ready();
        await headers();
        // Before its agent starts.
        if (selected.secrets.length || signedIn) noteAppPane(ptyId, [selected]);
        if (disposed || released || changed() || !await session.write(launch.command)) throw new Error('Launch refused');
      } catch (error) { release(); throw error; }
      return { ok: true };
    } catch { gateway?.close(); try { launch?.close(); } catch { /* closed lease */ } return { ok: false }; }
    finally { pending--; }
  }));
  return () => { disposed = true; closeAll(); unsubscribeLibrary(); offLock(); ipcMain.removeHandler(CONNECTOR_TERMINAL_IPC); ipcMain.removeHandler(`${CONNECTOR_TERMINAL_IPC}:targets`); };
}
