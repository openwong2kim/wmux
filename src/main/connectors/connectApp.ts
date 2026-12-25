// ─── Connecting an app for one bot — main's own steps ──────────────────────
//
// What stands behind a card on which the owner connects an app a bot asked
// for. The caller names a bot and a service of the catalog
// (shared/connectorServices.ts); address, sign-in addresses, tools and what is
// saved come from here, never from the window or the bot:
//
//  1. The connection: the library's own for that address, or a new one from
//     the catalog entry, for no bot and with no tools.
//  2. The sign-in, in the owner's browser, for reading rights only where the
//     service has them apart. One that is stored is used, and renewed only
//     when the service says it is over; a failure of any other kind is one.
//  3. The offer: the tools the service itself marks as reading. That mark is
//     the service's word.
//  4. Giving: the bot and the picked tools in one write, only tools of that
//     very offer, and only while the connection and its sign-in are the ones
//     it was made for.
//
// A connection that has tools already keeps them: the bot gets the same ones.
// One the owner set up in a way these steps would change for others (keys, off,
// for every bot, for terminals or other bots but without tools yet, or with
// tools that change things) is left alone (`review`). So is one that others
// use and that needs a new sign-in: another account there would be theirs too.

import { randomBytes } from 'node:crypto';
import { CONNECTOR_LIMITS, CONNECTOR_TOOL_RE, type Connector } from '../../shared/botConnector';
import type { ConnectorCheckResult } from '../../shared/connectorCheck';
import { CONNECTOR_SERVICES, serviceConnectorDraft, type ConnectorService } from '../../shared/connectorServices';
import type { ConnectorStore } from '../factory/connectorStore';
import type { ConnectorOAuthResult } from '../../shared/connectorOAuth';
import { checkConnector } from './checkConnector';
import type { ConnectorOAuth } from './connectorOAuth';
import { recordSignInUse } from '../factory/vaultLog';
import { onVaultLocked } from '../factory/vaultLock';

export const CONNECT_APP_LIMITS = {
  /** How long an offer may be answered. */
  OFFER_MS: 30 * 60_000,
  OFFERS_MAX: 32,
} as const;

export type ConnectAppRefusal =
  /** No service of the catalog. */
  | 'unknown_app'
  /** No bot can use a signed-in connection on this system (Windows). */
  | 'platform'
  /** It signs in with the owner's own OAuth client. */
  | 'own_client'
  /** The owner set its connection up in another way: they look at it. */
  | 'review'
  /** The bot has it, with tools. */
  | 'has_it'
  | 'busy'
  /** The library or the secure store cannot be used now. */
  | 'unavailable'
  | 'canceled'
  /** Not signed in: refused, or timed out. */
  | 'not_signed_in'
  /** Its tools could not be read. */
  | 'no_list'
  /** It marks no tool as reading. */
  | 'no_tools'
  /** No such offer, or it is too old. */
  | 'no_offer'
  /** The connection or its sign-in is another one by now. */
  | 'changed'
  /** Tools that are not of the offer, or none. */
  | 'bad_tools';

export interface AppOffer {
  id: string;
  botId: string;
  service: string;
  connectorId: string;
  /** The connection's name: with several for one service, which one it is. */
  connector: string;
  /** The tools to pick from; `title` is the service's own text. */
  tools: Array<{ name: string; title?: string }>;
  /** The connection has these tools already: they are not picked here. */
  fixed?: true;
  /** Its tools that are left out: they may change things, or a worker cannot
   *  name them. */
  leftOut: number;
  /** Reading tools beyond the most a connection holds. */
  beyond?: number;
  /** The other bots that have this connection. */
  alsoFor: string[];
  /** The sign-in itself may change things at the service: the owner's
   *  terminals asked for that, or it has no reading rights apart, or it gave
   *  more than asked (`wider`). The bot still gets the tools above only. */
  mayChange?: true;
  wider?: string[];
}

/** Where a request under way stands. `confirm`: the service signs in at other
 *  addresses than the catalog knows, and the browser opens once the owner
 *  approves them (`approve`). */
export interface AppProgress { phase: 'sign_in' | 'confirm' | 'tools'; consent?: ConnectorOAuthResult['consent'] }

/** `signedIn`: it ended, and the sign-in made for it stays stored. */
export type ConnectAppResult = { ok: true; offer: AppOffer } | { ok: false; code: ConnectAppRefusal; signedIn?: true };
export type GiveAppResult = { ok: true; connectorId: string; tools: number } | { ok: false; code: ConnectAppRefusal };

export interface ConnectAppDeps {
  store: () => Pick<ConnectorStore, 'list' | 'get' | 'save' | 'remove' | 'writeRefusal'> | null;
  oauth: () => Pick<ConnectorOAuth, 'hasRecord' | 'status' | 'connect' | 'approve' | 'cancel' | 'revision'> | null;
  /** The service's tools with the sign-in, recorded before it is used
   *  (vaultLog.ts); null when it may not be used now. `auth-required` only when
   *  the service takes the sign-in no more; a throw is a failure. */
  listTools: (c: Connector) => Promise<ConnectorCheckResult | null>;
  services?: readonly ConnectorService[];
  now?: () => number;
  platform?: NodeJS.Platform;
}

interface UnderWay { id?: string; signingIn: boolean; canceled: boolean; signedIn?: true }

const refuse = (code: ConnectAppRefusal): { ok: false; code: ConnectAppRefusal } => ({ ok: false, code });
const others = (c: Connector, botId: string): string[] => (c.scope.kind === 'bots' ? c.scope.botIds.filter((b) => b !== botId) : []);
const usedByOthers = (c: Connector, botId: string): boolean => others(c, botId).length > 0 || (c.terminalAccess?.mode ?? 'none') !== 'none';
const picked = (c: Connector): string[] => (c.tools.mode === 'listed' ? c.tools.allowed : []);

/** Whether these steps leave a connection to the owner: with keys or a header
 *  of its own for signing in, switched off, for every bot, open to every tool,
 *  or given to terminals or other bots while it has no tools (picking some for
 *  this bot would open them there). Pure. */
export function ownerSetItUp(c: Connector, botId: string): boolean {
  return !c.enabled || c.secrets.length > 0 || c.scope.kind === 'all' || c.tools.mode === 'all'
    || (c.tools.allowed.length === 0 && usedByOthers(c, botId))
    || Object.keys(c.remote?.headers ?? {}).some((h) => /authorization|cookie/i.test(h));
}

export class ConnectApp {
  private readonly offers = new Map<string, { offer: AppOffer; at: number; record: string; revision: number }>();
  /** By bot and service. */
  private readonly underWay = new Map<string, UnderWay>();

  constructor(private readonly deps: ConnectAppDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /** Steps 1 to 3. Opens the browser only when no sign-in is stored. */
  async connect(botId: string, serviceId: string): Promise<ConnectAppResult> {
    const service = (this.deps.services ?? CONNECTOR_SERVICES).find((s) => s.id === serviceId);
    if (!service) return refuse('unknown_app');
    if ((this.deps.platform ?? process.platform) === 'win32') return refuse('platform');
    if (service.setup !== 'oauth') return refuse('own_client');
    const key = `${botId} ${serviceId}`;
    if (this.underWay.has(key)) return refuse('busy');
    const run: UnderWay = { signingIn: false, canceled: false };
    this.underWay.set(key, run);
    try {
      const r = await this.steps(botId, service, run);
      const end: ConnectAppResult = run.canceled ? refuse('canceled') : r;
      return !end.ok && run.signedIn ? { ...end, signedIn: true } : end;
    } catch {
      return refuse('unavailable');
    } finally {
      this.underWay.delete(key);
    }
  }

  private async steps(botId: string, service: ConnectorService, run: UnderWay): Promise<ConnectAppResult> {
    const store = this.deps.store();
    const oauth = this.deps.oauth();
    if (!store || !oauth || store.writeRefusal()) return refuse('unavailable');
    const library = store.list();
    const there = library.filter((c) => c.transport === 'http' && c.remote?.url === service.url);
    const usable = there.filter((c) => !ownerSetItUp(c, botId));
    if (there.length > 0 && usable.length === 0) return refuse('review');
    let made: Connector | undefined;
    // The bot's own first, so that it is not given another account beside it.
    let c = usable.find((x) => x.scope.kind === 'bots' && x.scope.botIds.includes(botId))
      ?? usable.find((x) => oauth.hasRecord(x.id) === true) ?? usable[0];
    if (!c) {
      const names = new Set(library.map((x) => x.name));
      let name = service.id;
      for (let n = 2; names.has(name); n++) name = `${service.id.slice(0, 24)}-${n}`;
      const saved = store.save({ ...serviceConnectorDraft(service), name, enabled: true });
      if (!saved.ok) return refuse('unavailable');
      c = made = saved.connector;
    }
    const id = c.id;
    run.id = id;
    let signedIn = false;
    const signIn = async (): Promise<ConnectAppRefusal | null> => {
      const now = store.get(id);
      if (!now) return 'changed';
      if (usedByOthers(now, botId)) return 'review';
      run.signingIn = true;
      try {
        const r = await oauth.connect(id);
        if (r.status === 'authorized') { signedIn = true; run.signedIn = true; return null; }
        return r.status === 'busy' ? 'busy' : r.status === 'unavailable' ? 'unavailable' : 'not_signed_in';
      } finally { run.signingIn = false; }
    };
    try {
      const record = oauth.hasRecord(id);
      if (record === 'unknown') return refuse('unavailable');
      // One of an earlier version that may read more than it should is renewed.
      if (!record || oauth.status(id).older) {
        const why = await signIn();
        if (why) return refuse(why);
      }
      const first = await this.offer(botId, service, id, run);
      if (first !== 'sign_in') return first;
      // Ended at the service, or run out: once more, unless that was just now.
      const why = signedIn ? 'no_list' : await signIn();
      if (why) return refuse(why);
      const second = await this.offer(botId, service, id, run);
      return second === 'sign_in' ? refuse('no_list') : second;
    } finally {
      // Nothing of a sign-in that did not happen stays in the library.
      if (made && !signedIn && JSON.stringify(store.get(id)) === JSON.stringify(made)) store.remove(id);
    }
  }

  /** `sign_in`: the service does not take the stored sign-in. */
  private async offer(botId: string, service: ConnectorService, id: string, run: UnderWay): Promise<ConnectAppResult | 'sign_in'> {
    const c = this.deps.store()?.get(id);
    const oauth = this.deps.oauth();
    if (!c || !oauth || c.remote?.url !== service.url) return refuse('changed');
    if (ownerSetItUp(c, botId)) return refuse('review');
    if (run.canceled) return refuse('canceled');
    const record = JSON.stringify(c);
    const revision = oauth.revision(id);
    let listed: ConnectorCheckResult | null;
    try { listed = await this.deps.listTools(c); } catch { listed = { status: 'failed' }; }
    if (run.canceled) return refuse('canceled');
    if (!this.same(id, record, revision)) return refuse('changed');
    if (listed?.status === 'auth-required' && !listed.forbidden) return 'sign_in';
    if (!listed || listed.status !== 'ready') return refuse('no_list');
    const reading = (listed.readOnlyToolNames ?? []).filter((n) => CONNECTOR_TOOL_RE.test(n) && !n.includes('.'));
    const has = picked(c);
    // One that changes things would have the bot's every task refused.
    if (has.some((n) => !reading.includes(n))) return refuse('review');
    if (has.length > 0 && c.scope.kind === 'bots' && c.scope.botIds.includes(botId)) return refuse('has_it');
    const names = has.length > 0 ? has : reading.slice(0, CONNECTOR_LIMITS.TOOLS);
    if (names.length === 0) return refuse('no_tools');
    const { changes, wider } = oauth.status(id);
    const offer: AppOffer = {
      id: `app-${randomBytes(9).toString('base64url')}`,
      botId,
      service: service.id,
      connectorId: id,
      connector: c.name,
      tools: names.map((name) => ({ name, ...(listed.toolTitles && Object.hasOwn(listed.toolTitles, name) ? { title: listed.toolTitles[name] } : {}) })),
      ...(has.length > 0 ? { fixed: true as const } : {}),
      leftOut: listed.toolCount - reading.length,
      ...(reading.length > CONNECTOR_LIMITS.TOOLS ? { beyond: reading.length - CONNECTOR_LIMITS.TOOLS } : {}),
      alsoFor: others(c, botId),
      ...(changes || wider || !service.readScopes ? { mayChange: true as const } : {}),
      ...(wider ? { wider } : {}),
    };
    for (const [k, o] of this.offers) if (o.offer.botId === botId && o.offer.service === service.id) this.offers.delete(k);
    while (this.offers.size >= CONNECT_APP_LIMITS.OFFERS_MAX) this.offers.delete(this.offers.keys().next().value as string);
    this.offers.set(offer.id, { offer, at: this.now(), record, revision });
    return { ok: true, offer };
  }

  private same(id: string, record: string, revision: number): boolean {
    const oauth = this.deps.oauth();
    return !!oauth && oauth.revision(id) === revision && oauth.hasRecord(id) === true && JSON.stringify(this.deps.store()?.get(id)) === record;
  }

  /** Step 4: `tools` are names of the offer (ignored for a fixed one). */
  give(botId: string, offerId: string, tools: readonly string[]): GiveAppResult {
    const o = this.offers.get(offerId);
    if (!o || o.offer.botId !== botId || this.now() - o.at > CONNECT_APP_LIMITS.OFFER_MS) return refuse('no_offer');
    const store = this.deps.store();
    const c = store?.get(o.offer.connectorId);
    if (!store || !c || !this.same(c.id, o.record, o.revision)) {
      this.offers.delete(offerId);
      return refuse('changed');
    }
    const offered = o.offer.tools.map((t) => t.name);
    const allowed = o.offer.fixed ? offered : [...new Set(tools)];
    if (allowed.length === 0 || allowed.some((t) => !offered.includes(t))) return refuse('bad_tools');
    const saved = store.save({ ...c, tools: { mode: 'listed', allowed }, scope: { kind: 'bots', botIds: [...others(c, botId), botId] } });
    if (!saved.ok) return refuse('unavailable');
    this.offers.delete(offerId);
    return { ok: true, connectorId: c.id, tools: allowed.length };
  }

  /** Where the bot's request for this service stands; null when none runs. */
  progress(botId: string, serviceId: string): AppProgress | null {
    const run = this.underWay.get(`${botId} ${serviceId}`);
    if (!run) return null;
    if (!run.signingIn || !run.id) return { phase: 'tools' };
    const s = this.deps.oauth()?.status(run.id);
    return s?.status === 'confirm' && s.consent ? { phase: 'confirm', consent: s.consent } : { phase: 'sign_in' };
  }

  /** The owner approves the addresses `progress` showed. */
  approve(botId: string, serviceId: string, consentId: string): void {
    const run = this.underWay.get(`${botId} ${serviceId}`);
    if (run?.signingIn && run.id) this.deps.oauth()?.approve(run.id, consentId);
  }

  /** Stop this request. Only a sign-in of its own is ended: what it reads the
   *  tools with may be in use for other bots. */
  cancel(botId: string, serviceId: string): void {
    const run = this.underWay.get(`${botId} ${serviceId}`);
    if (!run) return;
    run.canceled = true;
    if (run.signingIn && run.id) this.deps.oauth()?.cancel(run.id);
  }
}

/** The tools a service lists, with the owner's sign-in: recorded before it is
 *  used, and ended by Lock all. Null when it may not be used now;
 *  `auth-required` when the service says the sign-in is over. */
export async function listWithSignIn(oauth: Pick<ConnectorOAuth, 'accessToken' | 'refusedByService'>, c: Connector): Promise<ConnectorCheckResult | null> {
  if (!recordSignInUse({ actor: 'owner', purpose: 'connection_check', signIns: [c.name] })) return null;
  const listing = new AbortController();
  const off = onVaultLocked(() => listing.abort());
  try {
    const token = await oauth.accessToken(c.id).catch((err: unknown) => {
      if (oauth.refusedByService(c.id)) return undefined;
      throw err;
    });
    if (listing.signal.aborted) return null;
    if (!token) return { status: 'auth-required' };
    const listed = await checkConnector(c, { ...(c.remote?.headers ?? {}), Authorization: `Bearer ${token}` }, listing.signal);
    return listing.signal.aborted ? null : listed;
  } finally {
    off();
  }
}
