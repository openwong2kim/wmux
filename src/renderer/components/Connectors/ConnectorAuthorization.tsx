import { useEffect, useRef, useState } from 'react';
import type { ConnectorOAuthAction, ConnectorOAuthStatus, ConnectorOAuthResult } from '../../../shared/connectorOAuth';
import { useT } from '../../hooks/useT';
import Button from '../ui/Button';
import Checkbox from '../ui/Checkbox';
import OAuthClientFields, { initialOAuthClient } from './OAuthClientFields';
import { parseConnectorOAuthClient } from '../../../shared/connectorOAuth';
import { connectorServiceAt, guidedByGoogle } from '../../../shared/connectorServices';

/** Independent of configuration enabled/disabled and server reachability. */
export default function ConnectorAuthorization({ id, fingerprint, onChange, endpoint = '', autoStart = false, onAuthorized }: { id: string; fingerprint: string; onChange: () => void; endpoint?: string; autoStart?: boolean; onAuthorized?: () => void }) {
  const t = useT();
  const [status, setStatus] = useState<ConnectorOAuthStatus>();
  const [statusRefresh, setStatusRefresh] = useState(0);
  const [consent, setConsent] = useState<ConnectorOAuthResult['consent']>();
  const [manual, setManual] = useState(() => !!initialOAuthClient(endpoint).issuer || endpoint === 'https://mcp.hubspot.com');
  const [client, setClient] = useState(() => initialOAuthClient(endpoint));
  // Ask for the rights to change things too (null: as the stored sign-in).
  const [changes, setChanges] = useState<boolean | null>(null);
  const [held, setHeld] = useState<Pick<ConnectorOAuthResult, 'wider' | 'widerMore' | 'older' | 'changes' | 'ended' | 'page'>>({});
  const service = connectorServiceAt(endpoint);
  const canNarrow = !!service?.readScopes && !service.readsOnly;
  const askChanges = canNarrow && (changes ?? held.changes === true);
  const generation = useRef(0);
  const started = useRef(false);
  const settledAttempt = useRef<number | undefined>(undefined);
  const reported = useRef(false);
  const authorizedCallback = useRef(onAuthorized);
  authorizedCallback.current = onAuthorized;
  const show = (r: ConnectorOAuthResult) => { setStatus(r.status); setConsent(r.consent); if (r.status === 'authorized' || r.status === 'expired' || r.status === 'signed-out') setHeld({ wider: r.wider, widerMore: r.widerMore, older: r.older, changes: r.changes, ended: r.ended, page: r.page }); };
  useEffect(() => {
    if (status === 'authorized' && !reported.current) { reported.current = true; authorizedCallback.current?.(); }
    if (status !== 'authorized') reported.current = false;
  }, [status]);
  useEffect(() => {
    // One that allows changes is renewed only after the owner saw the tick.
    if (autoStart && !manual && !(canNarrow && held.changes) && (status === 'signed-out' || status === 'expired') && !started.current) {
      started.current = true;
      void action('connect');
    }
  }, [autoStart, manual, status, canNarrow, held]);
  useEffect(() => {
    let alive = true;
    const refresh = () => { void window.electronAPI?.connectorOAuth?.action('status', id).then((r) => { if (alive) { show(r); } }).catch(() => { if (alive) setStatus('unavailable'); }); };
    refresh();
    return () => { alive = false; generation.current++; };
  }, [id, fingerprint, statusRefresh]);
  useEffect(() => {
    // `asking`: the service has not said yet whether it ended the access.
    const asking = status === 'signed-out' && held.ended === 'asking';
    if (status !== 'authorizing' && !asking) return;
    let alive = true;
    const attempt = generation.current;
    const timer = setInterval(() => {
      void window.electronAPI?.connectorOAuth?.action('status', id).then((r) => { if (alive && generation.current === attempt && (asking || settledAttempt.current !== attempt) && r.status !== 'authorizing' && !(asking && r.ended === 'asking')) { show(r); } }).catch(() => undefined);
    }, 2000);
    return () => { alive = false; clearInterval(timer); };
  }, [id, status, held.ended]);
  const action = async (value: ConnectorOAuthAction) => {
    const supplied = value === 'connect' && manual ? parseConnectorOAuthClient(client) : undefined;
    if (value === 'connect' && manual && !supplied) { setStatus('failed'); return; }
    const attempt = value === 'approve' ? generation.current : ++generation.current;
    if (value === 'connect') setHeld(({ ended: _gone, page: _page, ...rest }) => rest);
    // Disconnect in the catalog is no reason to sign in again there.
    if (value === 'disconnect') started.current = true;
    onChange();
    if (value === 'connect') setStatus('authorizing');
    try {
      const result = value === 'approve'
        ? await window.electronAPI.connectorOAuth.action(value, id, consent?.id)
        : value === 'connect' && askChanges ? await window.electronAPI.connectorOAuth.action(value, id, undefined, supplied, true)
        : supplied ? await window.electronAPI.connectorOAuth.action(value, id, undefined, supplied)
          : await window.electronAPI.connectorOAuth.action(value, id);
      if (generation.current === attempt && !(value === 'approve' && settledAttempt.current === attempt)) {
        if (value === 'connect') settledAttempt.current = attempt;
        show(result);
      }
    } catch { if (generation.current === attempt) { if (value === 'connect') settledAttempt.current = attempt; setStatus('failed'); } }
    finally { if (supplied) setClient((prior) => ({ ...prior, clientSecret: '' })); }
  };
  if (status === undefined) return null;
  if (status === 'unavailable') return autoStart ? <div className="flex flex-wrap items-center gap-2">
    <p role="status">{t('connectors.quick.unavailable')}</p>
    <Button onClick={() => { started.current = false; setStatus(undefined); setStatusRefresh((value) => value + 1); }}>{t('connectors.retry')}</Button>
  </div> : null;
  return <div className="flex flex-wrap items-center gap-2 text-[12px] text-[var(--text-sub)]">
    {!autoStart && status !== 'authorizing' && status !== 'confirm' && <details className="w-full" open={manual && !(guidedByGoogle(service) && status === 'authorized')}>
      <summary>{t('connectors.oauth.advanced')}</summary>
      <label><input type="checkbox" checked={manual} onChange={(e) => setManual(e.target.checked)} /> {t('connectors.oauth.useClient')}</label>
      {manual && <OAuthClientFields value={client} endpoint={endpoint} onChange={setClient} />}
    </details>}
    <span role="status">{t(`connectors.oauth.${status}`)}</span>
    {held.ended && status === 'signed-out' && <div className="flex w-full flex-wrap items-center gap-2">
      <p className="m-0" data-testid="connector-ended">{t(`connectors.oauth.ended.${held.ended}`)}</p>
      {(held.ended === 'unconfirmed' || held.ended === 'shared') && held.page && <Button data-testid="connector-access-page" onClick={() => void window.electronAPI?.shell?.openExternal(held.page as string).catch(() => undefined)}>{t('connectors.oauth.accessPage')}</Button>}
    </div>}
    {!!held.wider?.length && (status === 'authorized' || status === 'expired') && <p className="w-full break-words" data-testid="connector-wider">{t(held.widerMore ? 'connectors.oauth.widerMore' : 'connectors.oauth.wider', { rights: held.wider.join(', '), count: held.widerMore ?? 0 })}</p>}
    {held.older && (status === 'authorized' || status === 'expired') && <p className="w-full" data-testid="connector-older">{t('connectors.oauth.older')}</p>}
    {canNarrow && (!autoStart || held.changes) && status !== 'authorizing' && status !== 'confirm' && <label className="flex w-full cursor-pointer items-center gap-2"><Checkbox data-testid="connector-changes" aria-label={t('connectors.oauth.changes')} checked={askChanges} onCheckedChange={setChanges} />{t('connectors.oauth.changes')}</label>}
    {status === 'confirm' && consent && <div className="w-full break-all" role="alert">
      <p>{t('connectors.oauth.consent')}</p>
      <p>{t('connectors.oauth.resource')}: {consent.resource}</p>
      <p>{t('connectors.oauth.issuer')}: {consent.issuer}</p>
      <p>{t('connectors.oauth.authorizationOrigin')}: {consent.authorizationOrigin}</p>
      <Button onClick={() => void action('approve')}>{t('connectors.oauth.approve')}</Button>
    </div>}
    {status === 'authorizing' || status === 'confirm' ? <Button onClick={() => void action('cancel')}>{t('connectors.cancel')}</Button>
      : <Button onClick={() => void action('connect')}>{t('connectors.oauth.signIn')}</Button>}
    {(status === 'authorized' || status === 'expired') && <Button onClick={() => void action('disconnect')}>{t('connectors.oauth.disconnect')}</Button>}
  </div>;
}
