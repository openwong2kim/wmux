import { randomBytes } from 'node:crypto';
import type { OAuthClientProvider, OAuthDiscoveryState } from '@modelcontextprotocol/sdk/client/auth.js';
import type { OAuthClientInformationMixed, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import { connectorAddressKey, isConnectorUrl, type Connector } from '../../shared/botConnector';
import { parseConnectorOAuthClient, type ConnectorOAuthClient, type ConnectorOAuthResult } from '../../shared/connectorOAuth';
import { connectorServiceAt, type ConnectorService } from '../../shared/connectorServices';
import { ConnectorOAuthStore, type OAuthRecord } from './oauthStore';
import { createOAuthFetch } from './oauthFetch';
import { createOAuthCallback } from './oauthCallback';

interface Options {
  store: ConnectorOAuthStore;
  getConnector: (id: string) => Connector | undefined;
  openBrowser: (url: string) => Promise<void>;
  fetch?: typeof fetch;
  timeoutMs?: number;
  revokeTimeoutMs?: number;
  /** What the catalog knows of an endpoint (connectorServices.ts). */
  service?: (url: string) => Pick<ConnectorService, 'signIn' | 'readScopes' | 'readsOnly'> | undefined;
}

const scopeList = (raw: string | undefined): string[] => (raw ?? '').split(/[\s,]+/).filter(Boolean);
/** Who signed in, and staying signed in: no right to anything of the account's. */
const NO_RIGHT = new Set(['openid', 'profile', 'email', 'offline_access', 'https://www.googleapis.com/auth/userinfo.email', 'https://www.googleapis.com/auth/userinfo.profile']);
const WIDER_SHOWN = { NAMES: 10, NAME: 60 } as const;

/** The rights a sign-in has beyond the ones asked for. A service that names
 *  none gave what was asked (RFC 6749 5.1). Pure. */
export function widerScopes(rec: Pick<OAuthRecord, 'askedScope' | 'tokens'>): string[] {
  if (rec.askedScope === undefined) return [];
  const asked = new Set(scopeList(rec.askedScope));
  return [...new Set(scopeList(rec.tokens.scope))].filter((s) => !asked.has(s) && !NO_RIGHT.has(s));
}

/** The rights to register for and ask for: where the catalog knows a
 *  service's reading rights, those of them it still offers, unless `changes`;
 *  else all it lists. With staying signed in, when it offers that. Undefined:
 *  it lists none. Throws when none of the reading rights is left. Pure. */
export function scopeToAsk(service: Pick<ConnectorService, 'readScopes'> | undefined, changes: boolean, offered: readonly string[] | undefined, signInOffers: readonly string[] | undefined): string | undefined {
  const read = changes ? undefined : service?.readScopes?.filter((s) => !offered || offered.includes(s));
  if (read && !read.some((s) => !NO_RIGHT.has(s))) throw new Error('Reading rights unknown');
  const ask = read ?? offered ?? [];
  if (ask.length === 0) return undefined;
  const stay = offered?.includes('offline_access') || signInOffers?.includes('offline_access');
  return [...new Set([...ask, ...(stay ? ['offline_access'] : [])])].join(' ');
}
/** Main-only OAuth sessions. Interactive auth is always an explicit owner action. */
export class ConnectorOAuth {
  private consent = new Map<string, { view: NonNullable<ConnectorOAuthResult['consent']>; approve: () => void }>();
  private revoked = new Set<string>();
  private endpoints = new Map<string, string>();
  private revisions = new Map<string, number>();
  revision(id: string): number { return this.revisions.get(id) ?? 0; }
  private active = new Map<string, AbortController>();
  /** One non-interactive refresh per connection, shared by every caller. */
  private refreshing = new Map<string, Promise<OAuthRecord>>();
  /** Sign-ins being ended while their refresh is under way: told its tokens. */
  private ending = new Map<string, (tokens: OAuthTokens) => void>();
  private revisionListeners = new Set<(id: string) => void>();
  /** Told after a connection's sign-in is replaced or removed (its revision
   *  went up): what was granted on the old one is void. */
  onRevision(listener: (id: string) => void): () => void {
    this.revisionListeners.add(listener);
    return () => { this.revisionListeners.delete(listener); };
  }
  private bumpRevision(id: string): void {
    this.revisions.set(id, this.revision(id) + 1);
    for (const listener of [...this.revisionListeners]) {
      try { listener(id); } catch { /* a listener never blocks a sign-out */ }
    }
  }
  constructor(private options: Options) {}
  private service(url: string) {
    return (this.options.service ?? connectorServiceAt)(url);
  }
  private connector(id: string): Connector {
    const c = this.options.getConnector(id);
    if (!c || c.transport !== 'http' || !c.remote || !isConnectorUrl(c.remote.url)
      || c.secrets.length || Object.keys(c.remote.headers).some((h) => /authorization|cookie/i.test(h))) throw new Error('OAuth unavailable');
    return c;
  }
  /** Called synchronously on library mutation and after library startup. */
  reconcile(): void {
    const ids = new Set(this.endpoints.keys());
    try { for (const id of this.options.store.ids()) ids.add(id); } catch { /* still reconcile known connections */ }
    for (const id of ids) {
      let c: Connector | undefined;
      try { c = this.options.getConnector(id); } catch { continue; }
      const endpoint = c?.transport === 'http' && c.remote && isConnectorUrl(c.remote.url)
        && !c.secrets.length && !Object.keys(c.remote.headers).some((h) => /authorization|cookie/i.test(h)) ? c.remote.url : undefined;
      // Definite library changes revoke even while the keychain is locked.
      if (!endpoint || (this.endpoints.has(id) && this.endpoints.get(id) !== endpoint)) {
        this.disconnect(id); continue;
      }
      this.endpoints.set(id, endpoint);
      // A transient read/decryption failure is not evidence of removal.
      // Keep the encrypted record; token access still fails closed in read().
      if (!this.options.store.available() || this.active.has(id)) continue;
      try {
        if (!this.options.store.read(id, endpoint)) this.disconnect(id);
      } catch { /* preserve credentials until secure storage is readable again */ }
    }
  }
  status(id: string): ConnectorOAuthResult {
    try {
      const c = this.connector(id);
      if (!this.options.store.available()) return { status: 'unavailable' };
      const consent = this.consent.get(id);
      if (consent) return { status: 'confirm', consent: consent.view };
      if (this.active.get(id) && !this.active.get(id)?.signal.aborted) return { status: 'authorizing' };
      const record = this.revoked.has(id) ? undefined : this.options.store.read(id, c.remote!.url);
      if (!record) return { status: 'signed-out' };
      const wider = widerScopes(record);
      const service = this.service(c.remote!.url);
      // One made before wmux noted what it asked for had asked for everything.
      const before = record.askedScope === undefined && !!service?.readScopes;
      return {
        status: record.expiresAt > Date.now() ? 'authorized' : 'expired',
        ...(wider.length > 0 ? { wider: wider.slice(0, WIDER_SHOWN.NAMES).map((w) => (w.length > WIDER_SHOWN.NAME ? `${w.slice(0, WIDER_SHOWN.NAME)}…` : w)) } : {}),
        ...(wider.length > WIDER_SHOWN.NAMES ? { widerMore: wider.length - WIDER_SHOWN.NAMES } : {}),
        ...(service?.readsOnly ? (before ? { older: true } : {}) : record.changes || before ? { changes: true } : {}),
      };
    } catch { return { status: 'unavailable' }; }
  }
  approve(id: string, consentId: string): ConnectorOAuthResult {
    const pending = this.consent.get(id);
    if (pending?.view.id === consentId) pending.approve();
    return this.status(id);
  }
  cancel(id: string): ConnectorOAuthResult {
    this.active.get(id)?.abort();
    return this.status(id);
  }
  /** End a sign-in here, at once, and then ask the service to end it too
   *  (`ended` settles with its answer, never rejects). */
  private end(id: string): { here: ConnectorOAuthResult; ended: Promise<ConnectorOAuthResult['ended']> } {
    let record: OAuthRecord | undefined;
    let unread = false;
    try { record = this.options.store.read(id, null); } catch { unread = true; }
    this.revoked.add(id);
    this.endpoints.delete(id);
    // A refresh already sent may bring new tokens in place of the ones read
    // above: it runs out, keeps nothing (`ending`), and hands them over.
    const refresh = this.ending.has(id) ? undefined : this.refreshing.get(id);
    let fresh: OAuthTokens | undefined;
    if (refresh) this.ending.set(id, (t) => { fresh = t; });
    this.bumpRevision(id);
    if (!this.ending.has(id)) this.cancel(id);
    let here: ConnectorOAuthResult;
    try { this.options.store.remove(id); here = { status: 'signed-out' }; }
    catch { here = { status: 'failed' }; }
    const ended = async (): Promise<ConnectorOAuthResult['ended']> => {
      if (refresh) {
        await refresh.catch(() => undefined);
        this.ending.delete(id);
      }
      if (!record) return unread ? 'unconfirmed' : undefined;
      if (this.sharesClient(id, record)) return 'shared';
      const tokens = fresh ? { ...record.tokens, ...fresh } : record.tokens;
      return await this.revokeAtService(record, tokens) ? 'yes' : 'unconfirmed';
    };
    return { here, ended: ended().catch(() => 'unconfirmed' as const) };
  }
  /** Whether another stored sign-in uses the same client at the same issuer
   *  (the owner's own for several Google services): ending one there may end
   *  them all. One that cannot be read counts as such. */
  private sharesClient(id: string, record: OAuthRecord): boolean {
    if (!record.suppliedClient) return false;
    return this.options.store.ids().some((other) => {
      if (other === id) return false;
      try {
        const o = this.options.store.read(other, null);
        return o?.client.client_id === record.client.client_id && o.tokens.issuer === record.tokens.issuer;
      } catch { return true; }
    });
  }
  /** RFC 7009, one try: the refresh token first, since it is the one that
   *  lasts. Whether the service said it ended them. Nothing is logged. */
  private async revokeAtService(record: OAuthRecord, tokens: OAuthTokens): Promise<boolean> {
    if (!record.revocation) return false;
    const signal = AbortSignal.timeout(this.options.revokeTimeoutMs ?? 10_000);
    const client = record.client as { client_id: string; client_secret?: string; token_endpoint_auth_method?: string };
    const basic = client.client_secret !== undefined && (client.token_endpoint_auth_method ?? 'client_secret_basic') === 'client_secret_basic';
    const ask = async (token: string, hint: 'refresh_token' | 'access_token'): Promise<'yes' | 'unsupported' | 'no'> => {
      const body = new URLSearchParams({ token, token_type_hint: hint });
      if (!basic) {
        body.set('client_id', client.client_id);
        if (client.client_secret !== undefined && client.token_endpoint_auth_method !== 'none') body.set('client_secret', client.client_secret);
      }
      const credentials = [client.client_id, client.client_secret ?? ''].map(encodeURIComponent).join(':');
      const res = await (this.options.fetch ?? createOAuthFetch(record.endpoint))(record.revocation as string, {
        method: 'POST', body, redirect: 'error', credentials: 'omit', signal,
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json', ...(basic ? { Authorization: `Basic ${Buffer.from(credentials).toString('base64')}` } : {}) },
      });
      if (res.status === 200) return 'yes';
      return (await res.text()).includes('unsupported_token_type') ? 'unsupported' : 'no';
    };
    const lasting = tokens.refresh_token ? await ask(tokens.refresh_token, 'refresh_token') : null;
    const access = await ask(tokens.access_token, 'access_token');
    // A service that ends only the lasting one ends what came from it too (RFC 7009 2.1).
    return lasting === null ? access === 'yes' : lasting === 'yes' && access !== 'no';
  }
  /** The library changed or a caller needs it gone now: the service is asked
   *  on the side. */
  disconnect(id: string): ConnectorOAuthResult {
    return this.end(id).here;
  }
  /** Disconnect by the owner: with what the service said. */
  async disconnectAndTell(id: string): Promise<ConnectorOAuthResult> {
    const { here, ended } = this.end(id);
    const said = await ended;
    return { ...here, ...(said ? { ended: said } : {}) };
  }
  dispose(): void { for (const controller of this.active.values()) controller.abort(); }
  /** `changes`: ask for every right the service lists, not only the reading ones. */
  async connect(id: string, suppliedClient?: ConnectorOAuthClient, changes = false): Promise<ConnectorOAuthResult> {
    if (this.active.has(id) || this.active.size >= 4) return { status: 'busy' };
    if (suppliedClient !== undefined && !parseConnectorOAuthClient(suppliedClient)) return { status: 'failed' };
    try { await this.run(id, true, undefined, suppliedClient, changes); return { ...this.status(id), status: 'authorized' }; }
    catch { return { status: 'failed' }; }
  }
  /** Caller must recheck the configuration after use. Never falls back to stale tokens. */
  async accessToken(id: string): Promise<string | undefined> {
    const c = this.connector(id);
    if (this.revoked.has(id)) return undefined;
    const saved = this.options.store.read(id, c.remote!.url);
    if (!saved) return undefined;
    if (saved.expiresAt > Date.now() + 30_000) return saved.tokens.access_token;
    // Callers that find a refresh under way wait for it instead of failing:
    // several bot workers' gateways may hold the same connection.
    const pending = this.refreshing.get(id);
    if (pending) return (await pending).tokens.access_token;
    if (this.active.has(id) || this.active.size >= 4) throw new Error('Authorization busy');
    const refresh = this.run(id, false, saved);
    this.refreshing.set(id, refresh);
    try { return (await refresh).tokens.access_token; }
    finally { if (this.refreshing.get(id) === refresh) this.refreshing.delete(id); }
  }
  /** Whether a sign-in is stored for the connection: 'unknown' when the
   *  secure store cannot be read now. Never starts a sign-in. */
  hasRecord(id: string): boolean | 'unknown' {
    let c: Connector;
    try { c = this.connector(id); } catch { return false; }
    if (this.revoked.has(id)) return false;
    try {
      if (!this.options.store.available()) return 'unknown';
      return !!this.options.store.read(id, c.remote!.url);
    } catch { return 'unknown'; }
  }
  /** Whether an interactive sign-in waits on the owner's consent. */
  awaitingConsent(id: string): boolean {
    return this.consent.has(id);
  }
  private async run(id: string, interactive: boolean, saved?: OAuthRecord, suppliedClient = saved?.suppliedClient, changes = saved?.changes === true): Promise<OAuthRecord> {
    if (suppliedClient && !parseConnectorOAuthClient(suppliedClient)) throw new Error('Invalid OAuth client');
    const connector = this.connector(id);
    if (!this.options.store.available()) throw new Error('Secure storage unavailable');
    const endpoint = connector.remote!.url;
    this.endpoints.set(id, endpoint);
    const snapshot = connectorAddressKey(connector);
    const controller = new AbortController();
    this.active.set(id, controller);
    const timer = setTimeout(() => controller.abort(), this.options.timeoutMs ?? (interactive ? 120_000 : 15_000));
    const valid = () => {
      if (controller.signal.aborted || this.ending.has(id) || this.active.get(id) !== controller || connectorAddressKey(this.options.getConnector(id)) !== snapshot) throw new Error('Authorization changed');
    };
    let callback: Awaited<ReturnType<typeof createOAuthCallback>> | undefined;
    let client: OAuthClientInformationMixed | undefined = saved?.client ?? (suppliedClient ? {
      client_id: suppliedClient.clientId, client_secret: suppliedClient.clientSecret,
      issuer: suppliedClient.issuer, token_endpoint_auth_method: suppliedClient.tokenAuthMethod,
    } : undefined);
    let tokens: OAuthTokens | undefined = saved?.tokens;
    let expiresAt = saved?.expiresAt ?? 0;
    let verifier = '';
    let askedScope = saved?.askedScope;
    let revocation = saved?.revocation;
    const service = this.service(endpoint);
    if (service?.readsOnly) changes = false;
    let discovery: OAuthDiscoveryState | undefined;
    const issuerRequirements = new Map<string, boolean>();
    const state = randomBytes(32).toString('base64url');
    try {
      // Keep lightweight credential reconciliation synchronous at startup, but
      // evaluate the SDK only when an authorization/refresh actually needs it.
      const { auth, discoverOAuthServerInfo } = await import('@modelcontextprotocol/sdk/client/auth.js');
      valid();
      if (interactive) callback = await createOAuthCallback(state, controller.signal, (issuer) => {
        const metadata = discovery?.authorizationServerMetadata;
        if (!metadata?.issuer) return false;
        return issuer === null ? issuerRequirements.get(metadata.issuer) !== true : issuer === metadata.issuer;
      }, suppliedClient?.callbackPort);
      const redirectUrl = callback?.redirectUrl ?? saved?.redirectUrl;
      if (!redirectUrl) throw new Error('Missing redirect');
      const allowedUrl = (raw: string) => {
        if (!isConnectorUrl(raw)) throw new Error('Unsafe OAuth endpoint');
        const url = new URL(raw);
        // A remote server cannot use discovery to reach local HTTP services.
        if (url.protocol !== 'https:' && url.origin !== new URL(endpoint).origin) throw new Error('Unsafe OAuth endpoint');
        return url;
      };
      const provider: OAuthClientProvider = {
        redirectUrl,
        clientMetadata: { client_name: 'wmux', redirect_uris: [redirectUrl], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: suppliedClient?.tokenAuthMethod ?? 'none' },
        state: () => state,
        clientInformation: () => client,
        saveClientInformation: (value) => { valid(); client = value; },
        tokens: () => tokens,
        saveTokens: (value) => {
          this.ending.get(id)?.(value);
          valid();
          if (!value.issuer || value.token_type.toLowerCase() !== 'bearer' || /[\r\n]/.test(value.access_token)) throw new Error('Invalid token');
          tokens = { ...(value.scope === undefined && tokens?.scope !== undefined ? { scope: tokens.scope } : {}), ...value, ...(value.refresh_token ? {} : tokens?.issuer === value.issuer && tokens.refresh_token ? { refresh_token: tokens.refresh_token } : {}) };
          expiresAt = Date.now() + Math.max(0, value.expires_in ?? 300) * 1000;
          if (!Number.isFinite(expiresAt)) throw new Error('Invalid token expiry');
        },
        saveCodeVerifier: (value) => { valid(); verifier = value; },
        codeVerifier: () => { valid(); if (!verifier) throw new Error('Missing verifier'); return verifier; },
        redirectToAuthorization: async (url) => {
          valid(); if (!interactive) throw new Error('Sign in required');
          allowedUrl(url.href);
          if (url.searchParams.get('state') !== state || url.searchParams.get('code_challenge_method') !== 'S256') throw new Error('Unsafe authorization');
          askedScope = url.searchParams.get('scope') ?? undefined;
          if (suppliedClient?.offlineAccess) { url.searchParams.set('access_type', 'offline'); url.searchParams.set('prompt', 'consent'); }
          await this.options.openBrowser(url.href);
        },
        discoveryState: () => discovery,
        saveDiscoveryState: async (value) => {
          valid();
          const metadata = value.authorizationServerMetadata;
          if (!metadata?.issuer || metadata.issuer !== value.authorizationServerUrl) throw new Error('Issuer mismatch');
          // A pre-registered secret belongs to this exact issuer/token endpoint.
          // A resource's discovery document cannot redirect it to another host.
          if (suppliedClient && (metadata.issuer !== suppliedClient.issuer || metadata.token_endpoint !== suppliedClient.tokenEndpoint)) throw new Error('OAuth client destination changed');
          allowedUrl(metadata.issuer);
          if (metadata.authorization_endpoint) allowedUrl(metadata.authorization_endpoint);
          if (metadata.token_endpoint) allowedUrl(metadata.token_endpoint);
          if (metadata.registration_endpoint) allowedUrl(metadata.registration_endpoint);
          if (!interactive && saved?.tokens.issuer !== metadata.issuer) throw new Error('Issuer changed');
          if (interactive && discovery?.authorizationServerMetadata?.issuer !== metadata.issuer) {
            if (!metadata.authorization_endpoint) throw new Error('Missing authorization endpoint');
            // Exactly the addresses the catalog has for this service: the
            // owner's press on it was the answer. Anything else is shown.
            const known = service?.signIn;
            if (!(known && metadata.issuer === known.issuer && new URL(metadata.authorization_endpoint).origin === known.authorizationOrigin
              && new URL(metadata.token_endpoint).origin === known.tokenOrigin)) await new Promise<void>((resolve, reject) => {
              const abort = () => { this.consent.delete(id); reject(new Error('Authorization canceled')); };
              controller.signal.addEventListener('abort', abort, { once: true });
              this.consent.set(id, {
                view: { id: randomBytes(16).toString('hex'), resource: endpoint, issuer: metadata.issuer, authorizationOrigin: new URL(metadata.authorization_endpoint!).origin },
                approve: () => { controller.signal.removeEventListener('abort', abort); this.consent.delete(id); resolve(); },
              });
              if (controller.signal.aborted) abort();
            });
            valid();
          }
          discovery = value;
          const at = metadata.revocation_endpoint;
          revocation = typeof at === 'string' && isConnectorUrl(at) && new URL(at).origin === new URL(metadata.token_endpoint).origin ? at : undefined;
        },
        invalidateCredentials: (scope) => {
          valid();
          if (suppliedClient && (scope === 'all' || scope === 'client')) throw new Error('OAuth client rejected');
          if (scope === 'all' || scope === 'client') client = undefined;
          if (scope === 'all' || scope === 'tokens') tokens = undefined;
          if (scope === 'all' || scope === 'verifier') verifier = '';
          if (scope === 'all' || scope === 'discovery') discovery = undefined;
        },
      };
      const fetchFn: typeof fetch = async (input, init) => {
        valid(); allowedUrl(input instanceof Request ? input.url : String(input));
        const timeout = AbortSignal.timeout(10_000);
        const response = await (this.options.fetch ?? createOAuthFetch(endpoint))(input, { ...init, redirect: 'error', credentials: 'omit', signal: AbortSignal.any([controller.signal, timeout]) });
        if (!response.body) return response;
        let size = 0;
        const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({ transform(chunk, sink) {
          size += chunk.byteLength;
          if (size > 1024 * 1024) { sink.error(new Error('OAuth response too large')); return; }
          sink.enqueue(chunk);
        } }));
        const text = await new Response(body).text();
        try {
          const metadata = JSON.parse(text);
          // Only discovery documents may set callback issuer requirements;
          // registration/token responses must not weaken them.
          const source = new URL(input instanceof Request ? input.url : String(input));
          if ((init?.method ?? 'GET').toUpperCase() === 'GET' && source.pathname.includes('/.well-known/')
            && typeof metadata.issuer === 'string' && typeof metadata.authorization_endpoint === 'string') {
            issuerRequirements.set(metadata.issuer, metadata.authorization_response_iss_parameter_supported === true);
          }
        } catch { /* The SDK validates response formats. */ }
        return new Response(text || null, { status: response.status, statusText: response.statusText, headers: response.headers });
      };
      // Without this the SDK registers for, and asks for, all the service lists.
      let scope = suppliedClient?.scope;
      if (interactive && !scope) {
        const found = await discoverOAuthServerInfo(endpoint, { fetchFn });
        scope = scopeToAsk(service, changes, found.resourceMetadata?.scopes_supported, found.authorizationServerMetadata?.scopes_supported);
      }
      const result = await auth(provider, { serverUrl: endpoint, scope, fetchFn });
      if (result === 'REDIRECT') {
        if (!callback) throw new Error('Sign in required');
        const code = await callback.code;
        valid();
        await auth(provider, { serverUrl: endpoint, authorizationCode: code, scope, fetchFn });
      }
      valid();
      if (!client || !tokens || expiresAt <= Date.now()) throw new Error('Authorization incomplete');
      const record: OAuthRecord = { endpoint, redirectUrl, client, tokens, expiresAt, ...(askedScope !== undefined ? { askedScope } : {}), ...(revocation ? { revocation } : {}), ...(changes ? { changes: true } : {}), ...(suppliedClient ? { suppliedClient } : {}) };
      this.options.store.write(id, record);
      this.revoked.delete(id);
      if (interactive) this.bumpRevision(id);
      return record;
    } finally {
      this.consent.delete(id);
      clearTimeout(timer); controller.abort(); callback?.close();
      if (this.active.get(id) === controller) this.active.delete(id);
    }
  }
}
