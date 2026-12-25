import { useStore } from '../../stores';

/** After a connection is removed its row is gone: when the service did not
 *  confirm that it ended the access, or was not asked since other connections
 *  use the same client, a notice says so and leads to its page.
 *  Main ends the sign-in on its own; this only reads what came of it. */
export async function tellAfterRemoval(c: { id: string; name: string; transport: string }, t: (key: string, vars?: Record<string, string | number>) => string): Promise<void> {
  if (c.transport !== 'http') return;
  // The service is asked for 10 s at most, after a renewal of at most 15 s.
  for (let i = 0; i < 40; i++) {
    const r = await window.electronAPI?.connectorOAuth?.action('status', c.id).catch(() => undefined);
    if (r?.ended !== 'asking') {
      const page = r?.page;
      if (r?.ended === 'unconfirmed' || r?.ended === 'shared') useStore.getState().pushToast({ level: 'warn', persist: true, message: t(r.ended === 'shared' ? 'connectors.oauth.sharedAtService' : 'connectors.oauth.leftAtService', { name: c.name }),
        ...(page ? { action: { label: t('connectors.oauth.accessPage'), onClick: () => { void window.electronAPI?.shell?.openExternal(page).catch(() => undefined); } } } : {}) });
      return;
    }
    await new Promise((done) => { setTimeout(done, 1000); });
  }
}
