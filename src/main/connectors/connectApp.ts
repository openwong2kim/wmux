// ─── Connecting an app for one bot — main's own steps ──────────────────────
//
// What stands behind a card on which the owner connects an app a bot asked
// for. The caller names a bot and a service of the catalog
// (shared/connectorServices.ts); address, sign-in addresses, tools and what is
// saved come from here, never from the window or the bot:
//
//  1. The connection: the library's own for that address, or a new one from
//     the catalog entry, for no bot and with no tools.
//  2. The sign-in, in the owner's browser, for reading rights only. One that
//     is stored is used as it is.
//  3. The offer: the tools the service itself marks as reading. That mark is
//     the service's word.
//  4. Giving: the bot and the picked tools in one write, only tools of that
//     very offer, and only while the connection and its sign-in are the ones
//     it was made for.
//
// A connection that has tools already keeps them: the bot gets the same ones.
// One the owner set up in a way these steps would change for others (keys, off,
// for every bot, or with tools that change things) is left alone (`review`).

import { randomBytes } from 'node:crypto';
import { CONNECTOR_LIMITS, CONNECTOR_TOOL_RE, type Connector } from '../../shared/botConnector';
import type { ConnectorCheckResult } from '../../shared/connectorCheck';
import { CONNECTOR_SERVICES, serviceConnectorDraft, type ConnectorService } from '../../shared/connectorServices';
import type { ConnectorStore } from '../factory/connectorStore';
import type { ConnectorOAuth } from './connectorOAuth';

export const CONNECT_APP_LIMITS = {
  /** How long an offer may be answered. */
  OFFER_MS: 30 * 60_000,
  OFFERS_MAX: 32,
} as const;

export type ConnectAppRefusal =
  /** No service of the catalog. */
  | 'unknown_app'
  /** It signs in with the owner's own OAuth client. */
  | 'own_client'
  /** The owner set its connection up in another way: they look at it. */
  | 'review'
  /** The bot has it, with tools. */
  | 'has_it'
  | 'busy'
  /** The library or the secure store cannot be used now. */
  | 'unavailable'
  /** Not signed in: canceled, refused, or timed out. */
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
  /** The tools to pick from; `title` is the service's own text. */
  tools: Array<{ name: string; title?: string }>;
  /** The connection has these tools already: they are not picked here. */
  fixed?: true;
  /** Its tools that are left out: they may change things, or a worker cannot
   *  name them. */
  leftOut: number;
  /** The other bots that have this connection. */
  alsoFor: string[];
  /** The stored sign-in may change things too (the owner's own terminals). */
  changes?: true;
}

export type ConnectAppResult = { ok: true; offer: AppOffer } | { ok: false; code: ConnectAppRefusal };
export type GiveAppResult = { ok: true; connectorId: string; tools: number } | { ok: false; code: ConnectAppRefusal };

export interface ConnectAppDeps {
  store: () => Pick<ConnectorStore, 'list' | 'get' | 'save' | 'remove' | 'writeRefusal'> | null;
  oauth: () => Pick<ConnectorOAuth, 'hasRecord' | 'status' | 'connect' | 'cancel' | 'accessToken' | 'revision'> | null;
  /** The service's tools with the sign-in, recorded before it is used
   *  (vaultLog.ts); null when it may not be used now. */
  listTools: (c: Connector) => Promise<ConnectorCheckResult | null>;
  services?: readonly ConnectorService[];
  now?: () => number;
}

const refuse = (code: ConnectAppRefusal): { ok: false; code: ConnectAppRefusal } => ({ ok: false, code });
const others = (c: Connector, botId: string): string[] => (c.scope.kind === 'bots' ? c.scope.botIds.filter((b) => b !== botId) : []);
const picked = (c: Connector): string[] => (c.tools.mode === 'listed' ? c.tools.allowed : []);

/** Whether these steps leave a connection to the owner: with keys or a header
 *  of its own for signing in, switched off, for every bot, or open to every
 *  tool. Pure. */
export function ownerSetItUp(c: Connector): boolean {
  return !c.enabled || c.secrets.length > 0 || c.scope.kind === 'all' || c.tools.mode === 'all'
    || Object.keys(c.remote?.headers ?? {}).some((h) => /authorization|cookie/i.test(h));
}

export class ConnectApp {
  private readonly offers = new Map<string, { offer: AppOffer; at: number; record: string; revision: number }>();
  /** The connection each request under way is about, by bot and service. */
  private readonly underWay = new Map<string, string | null>();

  constructor(private readonly deps: ConnectAppDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /** Steps 1 to 3. Opens the browser only when no sign-in is stored. */
  async connect(botId: string, serviceId: string): Promise<ConnectAppResult> {
    const service = (this.deps.services ?? CONNECTOR_SERVICES).find((s) => s.id === serviceId);
    if (!service) return refuse('unknown_app');
    if (service.setup !== 'oauth') return refuse('own_client');
    const key = `${botId} ${serviceId}`;
    if (this.underWay.has(key)) return refuse('busy');
    this.underWay.set(key, null);
    try {
      return await this.steps(botId, service, key);
    } catch {
      return refuse('unavailable');
    } finally {
      this.underWay.delete(key);
    }
  }

  private async steps(botId: string, service: ConnectorService, key: string): Promise<ConnectAppResult> {
    const store = this.deps.store();
    const oauth = this.deps.oauth();
    if (!store || !oauth || store.writeRefusal()) return refuse('unavailable');
    const library = store.list();
    const there = library.filter((c) => c.transport === 'http' && c.remote?.url === service.url);
    const usable = there.filter((c) => !ownerSetItUp(c));
    if (there.length > 0 && usable.length === 0) return refuse('review');
    let made: Connector | undefined;
    let c = usable.find((x) => oauth.hasRecord(x.id) === true) ?? usable[0];
    if (!c) {
      const names = new Set(library.map((x) => x.name));
      let name = service.id;
      for (let n = 2; names.has(name); n++) name = `${service.id.slice(0, 24)}-${n}`;
      const saved = store.save({ ...serviceConnectorDraft(service), name, enabled: true });
      if (!saved.ok) return refuse('unavailable');
      c = made = saved.connector;
    }
    this.underWay.set(key, c.id);
    const record = oauth.hasRecord(c.id);
    if (record === 'unknown') return refuse('unavailable');
    // One of an earlier version that may read more than it should is renewed.
    if (!record || oauth.status(c.id).older) {
      const r = await oauth.connect(c.id);
      if (r.status !== 'authorized') {
        // Nothing of a sign-in that did not happen stays in the library.
        if (made && JSON.stringify(store.get(made.id)) === JSON.stringify(made)) store.remove(made.id);
        return refuse(r.status === 'busy' ? 'busy' : r.status === 'unavailable' ? 'unavailable' : 'not_signed_in');
      }
    }
    return this.offer(botId, service, c.id);
  }

  private async offer(botId: string, service: ConnectorService, id: string): Promise<ConnectAppResult> {
    const c = this.deps.store()?.get(id);
    const oauth = this.deps.oauth();
    if (!c || !oauth || c.remote?.url !== service.url) return refuse('changed');
    if (ownerSetItUp(c)) return refuse('review');
    const record = JSON.stringify(c);
    const revision = oauth.revision(id);
    const listed = await this.deps.listTools(c);
    if (!this.same(id, record, revision)) return refuse('changed');
    if (!listed || listed.status !== 'ready') return refuse('no_list');
    const reading = (listed.readOnlyToolNames ?? []).filter((n) => CONNECTOR_TOOL_RE.test(n) && !n.includes('.')).slice(0, CONNECTOR_LIMITS.TOOLS);
    const has = picked(c);
    // One that changes things would have the bot's every task refused.
    if (has.some((n) => !reading.includes(n))) return refuse('review');
    if (has.length > 0 && c.scope.kind === 'bots' && c.scope.botIds.includes(botId)) return refuse('has_it');
    const names = has.length > 0 ? has : reading;
    if (names.length === 0) return refuse('no_tools');
    const offer: AppOffer = {
      id: `app-${randomBytes(9).toString('base64url')}`,
      botId,
      service: service.id,
      connectorId: id,
      tools: names.map((name) => ({ name, ...(listed.toolTitles?.[name] ? { title: listed.toolTitles[name] } : {}) })),
      ...(has.length > 0 ? { fixed: true as const } : {}),
      leftOut: listed.toolCount - reading.length,
      alsoFor: others(c, botId),
      ...(oauth.status(id).changes ? { changes: true as const } : {}),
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

  /** End the sign-in this request waits for in the browser. */
  cancel(botId: string, serviceId: string): void {
    const id = this.underWay.get(`${botId} ${serviceId}`);
    if (id) this.deps.oauth()?.cancel(id);
  }
}
