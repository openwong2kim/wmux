import type { ConnectorOAuth } from '../../connectors/connectorOAuth';
import { ipcMain, type BrowserWindow } from 'electron';
import { CONNECTOR_CHECK_IPC, type ConnectorCheckResult } from '../../../shared/connectorCheck';
import { CONNECTOR_ID_RE } from '../../../shared/botConnector';
import { getConnectorStore } from '../../factory/connectorStore';
import { getSecretStore } from '../../factory/secretStore';
import { connectorKeyRefusal, type SecretRefusalCode } from '../../factory/vaultAccess';
import { onVaultLocked } from '../../factory/vaultLock';
import { isMainWindowSender } from '../mainWindowSender';
import { wrapHandler } from '../wrapHandler';

export function registerConnectorCheckHandlers(getWindow: () => BrowserWindow | null, source?: ConnectorOAuth | (() => Promise<ConnectorOAuth>)): () => void {
  const active = new Map<string, AbortController>();
  // The checks under way that use a key or a sign-in: Lock all ends them.
  const keyed = new Set<AbortController>();
  const offLock = onVaultLocked(() => { for (const c of keyed) c.abort('locked'); });
  ipcMain.removeHandler(CONNECTOR_CHECK_IPC);
  ipcMain.handle(CONNECTOR_CHECK_IPC, wrapHandler(CONNECTOR_CHECK_IPC, async (event, id: unknown): Promise<ConnectorCheckResult> => {
    if (!isMainWindowSender(event, getWindow()) || typeof id !== 'string' || !CONNECTOR_ID_RE.test(id)) return { status: 'unavailable' };
    if (active.has(id) || active.size >= 4) return { status: 'busy' };
    const connector = getConnectorStore()?.get(id);
    if (!connector || !connector.enabled) return { status: 'unavailable' };
    if (connector.transport !== 'http') return { status: 'unsupported' };
    const secretNames = connector.secrets.map((s) => s.secret);
    const store = getSecretStore();
    const ask = { names: [], connectionNames: secretNames };
    const refused = (code: SecretRefusalCode): ConnectorCheckResult => ({ status: connectorKeyRefusal(code) });
    if (secretNames.length) {
      const refusal = store ? store.refusal(ask) : { code: 'not_running' as const };
      if (refusal) return refused(refusal.code);
    }
    const headers = { ...connector.remote?.headers };
    const revision = store?.revision(secretNames);
    const fingerprint = JSON.stringify(connector);
    const controller = new AbortController();
    active.set(id, controller);
    const changed = (): ConnectorCheckResult => ({ status: controller.signal.reason === 'locked' ? 'keys-locked' : 'changed' });
    try {
      const oauth = typeof source === 'function' ? await source() : source;
      const { checkConnector } = await import('../../connectors/checkConnector');
      const authRevision = oauth?.revision(id);
      const authStatus = oauth?.status(id).status;
      const signedIn = !!oauth && (authStatus === 'authorized' || authStatus === 'expired');
      // One line for the check, on disk before a key or the sign-in is used.
      if (secretNames.length || signedIn) {
        const released = store?.release(ask, { actor: 'owner', purpose: 'connection_check', ...(signedIn ? { signIns: [connector.name] } : {}) });
        if (!released) return { status: 'not-recorded' };
        if (!released.ok) return refused(released.refusal.code);
        keyed.add(controller);
        for (const key of connector.secrets) {
          if (key.as === 'header') headers[key.header] = key.scheme === 'bearer' ? `Bearer ${released.env[key.secret]}` : released.env[key.secret];
        }
      }
      if (oauth && signedIn) {
        const token = await oauth.accessToken(id);
        if (token) headers.Authorization = `Bearer ${token}`;
      }
      if (controller.signal.aborted || authRevision !== oauth?.revision(id) || JSON.stringify(getConnectorStore()?.get(id)) !== fingerprint) return changed();
      const result = await checkConnector(connector, headers, controller.signal);
      // Never let a late check validate a removed/edited configuration or a
      // rotated key. This check has no persistent effects on the library.
      if (controller.signal.aborted || authRevision !== oauth?.revision(id) || JSON.stringify(getConnectorStore()?.get(id)) !== fingerprint
        || getSecretStore()?.revision(secretNames) !== revision) return changed();
      // A key may have ended, or lost its use here, while the check ran.
      const late = secretNames.length ? getSecretStore()?.refusal(ask) : null;
      return late ? refused(late.code) : result;
    } catch { return controller.signal.reason === 'locked' ? changed() : { status: 'failed' }; }
    finally { active.delete(id); keyed.delete(controller); }
  }));
  return () => {
    offLock();
    for (const controller of active.values()) controller.abort();
    active.clear();
    ipcMain.removeHandler(CONNECTOR_CHECK_IPC);
  };
}
