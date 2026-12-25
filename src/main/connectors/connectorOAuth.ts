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
  service?: (url: string) => Pick<ConnectorService, 'signIn' | 'readScopes' | 'readsOnly' | 'accessPage'> | undefined;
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
/** The one spelling of a sign-in server's name: an origin with no path or
 *  only `/` is written with no `/`; anything else stays as it is. Google's
 *  services name it with one, its own metadata without, and the SDK takes
 *  both. Pure. */
const issuerName = (issuer: string): string => {
  try { const { origin } = new URL(issuer); return issuer === `${origin}/` ? origin : issuer; } catch { return issuer; }
};

/** Whether two names are of one sign-in server (issuerName). Pure. */
export function sameIssuer(a: string | null | undefined, b: string | null | undefined): boolean {
  return !!a && !!b && issuerName(a) === issuerName(b);
}

const clientKey = (clientId: string, issuer: string | undefined): string => `${issuerName(issuer ?? '')} ${clientId}`;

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
  private ending = new Map<string, (tokens: OAuthTokens, revocation: OAuthRecord['revocation']) => void>();
  /** Those whose last refresh was sent but brought nothing: the service may
   *  hold newer tokens than the stored ones, and says yes to ending old ones. */
  private lost = new Set<string>();
  /** Those whose refresh the service refused (`invalid_grant`): signed out
   *  there. A refresh that failed in any other way says nothing of that. */
  private refused = new Set<string>();
  /** Sign-ins the service is being asked to end, and what it said last. */
  private endings = new Map<string, { client?: string; done: Promise<void> }>();
  private ended = new Map<string, Pick<ConnectorOAuthResult, 'ended' | 'page'>>();
  /** The owner's sign-in under way per connection; settles, never rejects. */
  private signIns = new Map<string, Promise<unknown>>();
  /** Sign-ins that wait for such an ending, and the client of each one under
   *  way. */
  private waiting = new Map<string, object>();
  private signingIn = new Map<string, string>();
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
      if (!this.options.store.available() || this.active.has(id) || this.waiting.has(id)) continue;
      try {
        if (!this.options.store.read(id, endpoint)) this.disconnect(id);
      } catch { /* preserve credentials until secure storage is readable again */ }
    }
  }
  status(id: string): ConnectorOAuthResult {
    // A removed connection has only this left to tell.
    if (this.ended.has(id) && !this.options.getConnector(id)) return this.goneStatus(id);
    try {
      const c = this.connector(id);
      if (!this.options.store.available()) return { status: 'unavailable' };
      const consent = this.consent.get(id);
      if (consent) return { status: 'confirm', consent: consent.view };
      if (this.waiting.has(id)) return { status: 'authorizing' };
      if (this.ending.has(id)) return this.goneStatus(id);
      if (this.active.get(id) && !this.active.get(id)?.signal.aborted) return { status: 'authorizing' };
      const record = this.revoked.has(id) ? undefined : this.options.store.read(id, c.remote!.url);
      if (!record) return this.goneStatus(id);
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
    this.waiting.delete(id);
    if (!this.ending.has(id)) this.active.get(id)?.abort();
    return this.status(id);
  }
  /** End a sign-in here, at once, and then ask the service to end it too;
   *  `status` says what came of it. */
  disconnect(id: string): ConnectorOAuthResult {
    let record: OAuthRecord | undefined;
    let unread = false;
    try { record = this.options.store.read(id, null); } catch { unread = true; }
    this.revoked.add(id);
    this.refused.delete(id);
    this.endpoints.delete(id);
    this.waiting.delete(id);
    // A refresh already sent may bring new tokens in place of the ones read
    // above: it runs out, keeps nothing (`ending`), and hands them over.
    const refresh = this.ending.has(id) ? undefined : this.refreshing.get(id);
    let fresh: { tokens: OAuthTokens; revocation: OAuthRecord['revocation'] } | undefined;
    if (refresh) this.ending.set(id, (tokens, revocation) => { fresh = { tokens, revocation }; });
    this.bumpRevision(id);
    if (!this.ending.has(id)) this.active.get(id)?.abort();
    let removed = true;
    try { this.options.store.remove(id); } catch { removed = false; }
    if (record || unread) {
      const client = record && clientKey(record.client.client_id, record.tokens.issuer);
      const page = record && this.service(record.endpoint)?.accessPage;
      const tell = (ended: ConnectorOAuthResult['ended']) => { this.ended.set(id, { ended, ...(page ? { page } : {}) }); };
      const asked = (async (): Promise<ConnectorOAuthResult['ended']> => {
        if (refresh) {
          await refresh.catch(() => undefined);
          this.ending.delete(id);
        }
        // Asked all the same: only its yes says nothing then.
        const unsure = !fresh && this.lost.delete(id);
        this.lost.delete(id);
        if (!record || !client) return 'unconfirmed';
        if (this.clientInUse(id, client, !!record.suppliedClient)) return 'shared';
        const done = await this.revokeAtService(fresh ? { ...record, revocation: fresh.revocation } : record, { ...record.tokens, ...fresh?.tokens });
        return done && !unsure ? 'yes' : 'unconfirmed';
      })().catch(() => 'unconfirmed' as const);
      const entry = { client, done: asked.then((said) => { if (this.endings.get(id) === entry) { this.endings.delete(id); tell(said); } }) };
      this.endings.set(id, entry);
      tell('asking');
    } else if (this.signingIn.has(id)) {
      // A sign-in under way may still bring tokens: its end says what came of them.
      this.ended.set(id, { ended: 'asking' });
    }
    return removed ? this.goneStatus(id) : { status: 'failed' };
  }
  private goneStatus(id: string): ConnectorOAuthResult {
    return { status: 'signed-out', ...this.ended.get(id) };
  }
  /** Whether another sign-in, stored or under way, uses this client (the
   *  owner's own for several Google services, or one a service gives to all):
   *  ending one there may end them all. With a client of the owner's, a stored
   *  one that cannot be read counts as such. `id`'s own stored one counts only
   *  for tokens that were not kept (`unkept`). */
  private clientInUse(id: string, client: string, supplied: boolean, unkept = false): boolean {
    if ([...this.signingIn].some(([other, c]) => other !== id && c === client)) return true;
    return this.options.store.ids().some((other) => {
      if (other === id && !unkept) return false;
      try {
        const o = this.options.store.read(other, null);
        return !!o && clientKey(o.client.client_id, o.tokens.issuer) === client;
      } catch { return supplied; }
    });
  }
  /** RFC 7009, one try each: the refresh token first, since it is the one that
   *  lasts and what came from it ends with it (2.1). Whether the service said
   *  it ended it. Nothing is logged. */
  private async revokeAtService(record: Pick<OAuthRecord, 'endpoint' | 'client' | 'revocation'>, tokens: OAuthTokens): Promise<boolean> {
    if (!record.revocation) return false;
    const { url, auth } = record.revocation;
    const signal = AbortSignal.timeout(this.options.revokeTimeoutMs ?? 10_000);
    const { client_id: clientId, client_secret: secret } = record.client;
    const ask = async (token: string, hint: 'refresh_token' | 'access_token'): Promise<boolean> => {
      const body = new URLSearchParams({ token, token_type_hint: hint });
      // As the SDK proves the client at the token address.
      const basic = auth === 'client_secret_basic' && secret !== undefined;
      if (!basic) body.set('client_id', clientId);
      if (auth === 'client_secret_post' && secret !== undefined) body.set('client_secret', secret);
      const res = await (this.options.fetch ?? createOAuthFetch(record.endpoint))(url, {
        method: 'POST', body, redirect: 'error', credentials: 'omit', signal,
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json', ...(basic ? { Authorization: `Basic ${Buffer.from(`${clientId}:${secret}`).toString('base64')}` } : {}) },
      });
      return res.status === 200;
    };
    if (!tokens.refresh_token) return ask(tokens.access_token, 'access_token');
    const ended = await ask(tokens.refresh_token, 'refresh_token');
    // Its answer changes nothing: many say no to one that is gone already.
    await ask(tokens.access_token, 'access_token').catch(() => false);
    return ended;
  }
  dispose(): void { for (const controller of this.active.values()) controller.abort(); }
  /** `changes`: ask for every right the service lists, not only the reading ones. */
  async connect(id: string, suppliedClient?: ConnectorOAuthClient, changes = false): Promise<ConnectorOAuthResult> {
    if (suppliedClient !== undefined && !parseConnectorOAuthClient(suppliedClient)) return { status: 'failed' };
    if (this.waiting.has(id)) return { status: 'busy' };
    // An ending under way comes first: it could end the new sign-in with the old.
    const client = suppliedClient && clientKey(suppliedClient.clientId, suppliedClient.issuer);
    const before: Array<Promise<unknown>> = this.endingsOf(id, client);
    // A canceled one may still be ending what the service gave it.
    const canceled = this.active.get(id)?.signal.aborted ? this.signIns.get(id) : undefined;
    if (canceled) before.push(canceled);
    if (before.length > 0) {
      const turn = {};
      this.waiting.set(id, turn);
      await Promise.all(before);
      if (this.waiting.get(id) !== turn) return this.status(id);
      this.waiting.delete(id);
    }
    // Counted apart from refreshes, which a sign-in left open must not stop.
    if (this.active.has(id) || this.active.size - this.refreshing.size >= 4) return { status: 'busy' };
    this.ended.delete(id);
    const run = this.run(id, true, undefined, suppliedClient, changes);
    const settled = run.catch(() => undefined);
    this.signIns.set(id, settled);
    try { await run; return { ...this.status(id), status: 'authorized' }; }
    catch { return { status: 'failed' }; }
    finally { if (this.signIns.get(id) === settled) this.signIns.delete(id); }
  }
  /** What a new sign-in waits for: endings of this connection or client. */
  private endingsOf(id: string, client: string | undefined): Array<Promise<void>> {
    return [...this.endings].filter(([other, e]) => other === id || (client !== undefined && e.client === client)).map(([, e]) => e.done);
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
    if (this.active.has(id) || this.refreshing.size >= 4) throw new Error('Authorization busy');
    const refresh = this.run(id, false, saved);
    this.refreshing.set(id, refresh);
    try { return (await refresh).tokens.access_token; }
    finally { if (this.refreshing.get(id) === refresh) this.refreshing.delete(id); }
  }
  /** The owner's own clients for this issuer, from the stored sign-ins, and
   *  whose each is: one client serves every service of an issuer. With their
   *  secrets: they never leave main. */
  ownerClients(issuer: string): Array<{ client: ConnectorOAuthClient; from: string }> {
    const found: Array<{ client: ConnectorOAuthClient; from: string }> = [];
    let ids: string[];
    try { ids = this.options.store.ids(); } catch { return found; }
    for (const from of ids) {
      // Disconnected, though its record could not be deleted.
      if (this.revoked.has(from)) continue;
      try {
        const client = this.options.store.read(from, null)?.suppliedClient;
        // Its scopes were that service's.
        if (client && sameIssuer(client.issuer, issuer)) { const { scope: _scope, ...rest } = client; found.push({ client: rest, from }); }
      } catch { /* one that cannot be read is not used */ }
    }
    return found;
  }
  /** Whether the service took the stored sign-in no more at its last refresh. */
  refusedByService(id: string): boolean { return this.refused.has(id); }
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
    if (interactive && suppliedClient) this.signingIn.set(id, clientKey(suppliedClient.clientId, suppliedClient.issuer));
    const timer = setTimeout(() => controller.abort(), this.options.timeoutMs ?? (!interactive ? 15_000 : suppliedClient ? 120_000 : 600_000));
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
    let revokeAt: string | undefined;
    let tokenAuth: string[] = [];
    let method: ((auth: string[]) => NonNullable<OAuthRecord['revocation']>['auth']) | undefined;
    const revocation = (): OAuthRecord['revocation'] => (revokeAt && method ? { url: revokeAt, auth: method(tokenAuth) } : saved?.revocation);
    // The code is being exchanged; tokens the service gave but nothing kept.
    let exchanging = false;
    let late: ConnectorOAuthResult['ended'];
    let received: OAuthTokens | undefined;
    let refreshSent = false;
    const service = this.service(endpoint);
    if (service?.readsOnly) changes = false;
    let discovery: OAuthDiscoveryState | undefined;
    const issuerRequirements = new Map<string, boolean>();
    const state = randomBytes(32).toString('base64url');
    try {
      // Keep lightweight credential reconciliation synchronous at startup, but
      // evaluate the SDK only when an authorization/refresh actually needs it.
      const { auth, discoverOAuthServerInfo, selectClientAuthMethod } = await import('@modelcontextprotocol/sdk/client/auth.js');
      method = (supported) => (client ? selectClientAuthMethod(client, supported) : 'none');
      valid();
      if (interactive) callback = await createOAuthCallback(state, controller.signal, (issuer) => {
        const metadata = discovery?.authorizationServerMetadata;
        if (!metadata?.issuer) return false;
        return issuer === null ? issuerRequirements.get(metadata.issuer) !== true : sameIssuer(issuer, metadata.issuer);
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
        saveClientInformation: async (value) => {
          valid(); client = value;
          // A service may give everyone the same client: as with the owner's.
          const key = clientKey(value.client_id, discovery?.authorizationServerMetadata?.issuer);
          this.signingIn.set(id, key);
          await Promise.all(this.endingsOf(id, key));
          valid();
        },
        tokens: () => tokens,
        saveTokens: (value) => {
          received = value;
          this.ending.get(id)?.(value, revocation());
          valid();
          if (!value.issuer || value.token_type.toLowerCase() !== 'bearer' || /[\r\n]/.test(value.access_token)) throw new Error('Invalid token');
          tokens = { ...(value.scope === undefined && tokens?.scope !== undefined ? { scope: tokens.scope } : {}), ...value, ...(value.refresh_token ? {} : tokens && sameIssuer(tokens.issuer, value.issuer) && tokens.refresh_token ? { refresh_token: tokens.refresh_token } : {}) };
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
          if (!metadata?.issuer || !sameIssuer(metadata.issuer, value.authorizationServerUrl)) throw new Error('Issuer mismatch');
          // A pre-registered secret belongs to this exact issuer/token endpoint.
          // A resource's discovery document cannot redirect it to another host.
          if (suppliedClient && (!sameIssuer(metadata.issuer, suppliedClient.issuer) || metadata.token_endpoint !== suppliedClient.tokenEndpoint)) throw new Error('OAuth client destination changed');
          allowedUrl(metadata.issuer);
          if (metadata.authorization_endpoint) allowedUrl(metadata.authorization_endpoint);
          if (metadata.token_endpoint) allowedUrl(metadata.token_endpoint);
          if (metadata.registration_endpoint) allowedUrl(metadata.registration_endpoint);
          if (!interactive && !sameIssuer(saved?.tokens.issuer, metadata.issuer)) throw new Error('Issuer changed');
          if (interactive && discovery?.authorizationServerMetadata?.issuer !== metadata.issuer) {
            if (!metadata.authorization_endpoint) throw new Error('Missing authorization endpoint');
            // Exactly the addresses the catalog has for this service: the
            // owner's press on it was the answer. Anything else is shown.
            const known = service?.signIn;
            if (!(known && sameIssuer(metadata.issuer, known.issuer) && new URL(metadata.authorization_endpoint).origin === known.authorizationOrigin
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
          // The SDK keeps it from OAuth metadata, not from OpenID metadata alone.
          const at = 'revocation_endpoint' in metadata ? metadata.revocation_endpoint : undefined;
          revokeAt = typeof at === 'string' && isConnectorUrl(at) && new URL(at).origin === new URL(metadata.token_endpoint).origin ? at : undefined;
          tokenAuth = metadata.token_endpoint_auth_methods_supported ?? [];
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
        const sendsGrant = (init?.method ?? 'GET').toUpperCase() === 'POST';
        if (!interactive && sendsGrant) refreshSent = true;
        const response = await (this.options.fetch ?? createOAuthFetch(endpoint))(input, { ...init, redirect: 'error', credentials: 'omit', // Canceling does not take back what the service gives for a code: that
          // answer is waited for, so that it can be ended (`received`).
          signal: exchanging && sendsGrant ? timeout : AbortSignal.any([controller.signal, timeout]) });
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
          if (refreshSent && sendsGrant && response.status >= 400 && response.status < 500 && metadata.error === 'invalid_grant') this.refused.add(id);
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
        exchanging = true;
        await auth(provider, { serverUrl: endpoint, authorizationCode: code, scope, fetchFn });
      }
      valid();
      if (!client || !tokens || expiresAt <= Date.now()) throw new Error('Authorization incomplete');
      const record: OAuthRecord = { endpoint, redirectUrl, client, tokens, expiresAt, ...(askedScope !== undefined ? { askedScope } : {}), ...(revocation() ? { revocation: revocation() } : {}), ...(changes ? { changes: true } : {}), ...(suppliedClient ? { suppliedClient } : {}) };
      this.options.store.write(id, record);
      this.revoked.delete(id);
      this.lost.delete(id);
      this.refused.delete(id);
      if (interactive) this.bumpRevision(id);
      return record;
    } catch (error) {
      if (refreshSent) this.lost.add(id);
      if (interactive && received && client) {
        late = this.clientInUse(id, clientKey(client.client_id, received.issuer), !!suppliedClient, true) ? 'shared'
          : await this.revokeAtService({ endpoint, client, revocation: revocation() }, received).catch(() => false) ? 'yes' : 'unconfirmed';
      }
      throw error;
    } finally {
      this.consent.delete(id);
      // Disconnected meanwhile (disconnect): with no tokens there is nothing to say.
      if (this.ended.get(id)?.ended === 'asking' && !this.endings.has(id)) {
        const page = this.service(endpoint)?.accessPage;
        if (late) this.ended.set(id, { ended: late, ...(page ? { page } : {}) });
        else this.ended.delete(id);
      }
      clearTimeout(timer); controller.abort(); callback?.close();
      if (this.active.get(id) === controller) { this.active.delete(id); this.signingIn.delete(id); }
    }
  }
}
