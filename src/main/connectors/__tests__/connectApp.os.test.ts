import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Connector } from '../../../shared/botConnector';
import type { ConnectorService } from '../../../shared/connectorServices';
import type { SecretCrypto } from '../../factory/secretStore';
import { ConnectorStore } from '../../factory/connectorStore';
import { checkConnector } from '../checkConnector';
import { CONNECT_APP_LIMITS, ConnectApp } from '../connectApp';
import { ConnectorOAuth } from '../connectorOAuth';
import { ConnectorOAuthStore } from '../oauthStore';

const cleanups: Array<() => void> = [];
afterEach(() => { for (const clean of cleanups.splice(0).reverse()) clean(); });
const crypto: SecretCrypto = { state: () => 'ok', encrypt: (s) => Buffer.from(Buffer.from(s).toString('base64')), decrypt: (b) => Buffer.from(b.toString(), 'base64').toString() };
const ADA = 'bot-0000000a';
const BEN = 'bot-0000000b';
const TOOLS = [
  { name: 'search', title: 'Search\u200b  pages', annotations: { readOnlyHint: true } },
  { name: 'fetch', annotations: { readOnlyHint: true } },
  { name: 'pages.list', annotations: { readOnlyHint: true } },
  { name: 'delete_page', annotations: { readOnlyHint: false } },
  { name: 'send' },
];

/** A stand-in service: its sign-in and its tools, on this computer. */
async function standIn() {
  let origin = '';
  let tools: unknown[] = TOOLS;
  /** The one token it still takes; every one it gave while undefined. */
  let takes: string | undefined;
  let grants = 0;
  const seen: string[] = [];
  const server = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    const send = (body: unknown) => res.end(JSON.stringify(body));
    if (req.url?.startsWith('/.well-known/oauth-protected-resource')) return send({ resource: `${origin}/mcp`, authorization_servers: [origin], scopes_supported: ['read', 'write'] });
    if (req.url?.startsWith('/.well-known/oauth-authorization-server')) return send({ issuer: origin, authorization_endpoint: `${origin}/authorize`, token_endpoint: `${origin}/token`, registration_endpoint: `${origin}/register`, response_types_supported: ['code'], code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'] });
    let raw = ''; for await (const chunk of req) raw += chunk;
    if (req.url === '/register') return send({ ...JSON.parse(raw), client_id: 'test-client' });
    if (req.url === '/token') return send({ access_token: `access-token-${++grants}`, refresh_token: 'refresh-token', token_type: 'Bearer', expires_in: 3600 });
    if (req.url === '/mcp') {
      if (req.method !== 'POST') { res.statusCode = 405; return res.end(); }
      seen.push(req.headers.authorization ?? '');
      if (takes !== undefined && req.headers.authorization !== `Bearer ${takes}`) { res.statusCode = 401; return send({}); }
      const m = JSON.parse(raw);
      if (!('id' in m)) { res.statusCode = 202; return res.end(); }
      return send({ jsonrpc: '2.0', id: m.id, result: m.method === 'initialize'
        ? { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'stand-in', version: '1' } }
        : { tools: tools.map((t) => ({ inputSchema: { type: 'object' }, ...(t as object) })) } });
    }
    res.statusCode = 404; return send({});
  });
  await new Promise<void>((r) => { server.listen(0, '127.0.0.1', r); });
  cleanups.push(() => { server.closeAllConnections(); server.close(); });
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { origin, seen, setTools: (t: unknown[]) => { tools = t; }, setTakes: (t: string) => { takes = t; } };
}

async function rig() {
  const s = await standIn();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wmux-app-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new ConnectorStore(path.join(dir, 'connectors.json'), { botIds: () => new Set([ADA, BEN]), log: () => undefined });
  const service: ConnectorService = {
    id: 'pages', name: 'Pages', category: 'productivity', url: `${s.origin}/mcp`, documentation: 'https://pages.example', setup: 'oauth',
    signIn: { issuer: s.origin, authorizationOrigin: s.origin, tokenOrigin: s.origin }, readScopes: ['read'],
  };
  const asked: string[] = [];
  let person: 'allows' | 'waits' = 'allows';
  const oauth = new ConnectorOAuth({
    store: new ConnectorOAuthStore(path.join(dir, 'oauth'), crypto), getConnector: (id) => store.get(id) ?? undefined, service: (url) => (url === service.url ? service : undefined),
    openBrowser: async (raw) => {
      const url = new URL(raw); asked.push(url.searchParams.get('scope') ?? '');
      if (person === 'waits') return;
      const back = new URL(url.searchParams.get('redirect_uri') ?? '');
      back.search = new URLSearchParams({ state: url.searchParams.get('state') ?? '', code: 'code', iss: s.origin }).toString();
      await fetch(back);
    },
  });
  cleanups.push(() => oauth.dispose());
  let now = 1_000;
  let mayUse = true;
  let platform: NodeJS.Platform = 'darwin';
  const app = new ConnectApp({
    get platform() { return platform; },
    store: () => store, oauth: () => oauth, now: () => now,
    services: [service, { ...service, id: 'mail', url: 'https://mail.example/mcp', setup: 'google' }],
    listTools: async (c) => (mayUse ? checkConnector(c, { Authorization: `Bearer ${await oauth.accessToken(c.id)}` }) : null),
  });
  const offered = async (bot = ADA) => { const r = await app.connect(bot, 'pages'); if (!r.ok) throw new Error(r.code); return r.offer; };
  const own = (extra: Partial<Connector>) => { const r = store.save({ name: 'mine', transport: 'http', remote: { url: service.url, headers: {} }, secrets: [], tools: { mode: 'listed', allowed: [] }, scope: { kind: 'bots', botIds: [] }, enabled: true, ...extra } as Parameters<ConnectorStore['save']>[0]); if (!r.ok) throw new Error(r.message); return r.connector; };
  return { s, app, store, oauth, asked, offered, own, service, tick: (ms: number) => { now += ms; }, setPerson: (p: typeof person) => { person = p; }, setMayUse: (v: boolean) => { mayUse = v; }, setPlatform: (p: NodeJS.Platform) => { platform = p; } };
}

describe('ConnectApp', () => {
  it('goes from nothing to a bot with reading tools: one sign-in, one write, nothing before the owner gives it', async () => {
    const r = await rig();
    const offer = await r.offered();
    expect(offer).toMatchObject({ service: 'pages', tools: [{ name: 'search', title: 'Search pages' }, { name: 'fetch' }], leftOut: 3, alsoFor: [] });
    expect(r.asked).toEqual(['read']);
    expect(r.store.list()).toMatchObject([{ name: 'pages', tools: { mode: 'listed', allowed: [] }, scope: { kind: 'bots', botIds: [] }, enabled: true }]);
    expect(r.store.forBot(ADA)).toEqual([]);
    expect(r.app.give(ADA, offer.id, ['search'])).toEqual({ ok: true, connectorId: offer.connectorId, tools: 1 });
    expect(r.store.forBot(ADA)).toMatchObject([{ tools: { mode: 'listed', allowed: ['search'] } }]);
    expect(r.store.forBot(BEN)).toEqual([]);
    expect(await r.app.connect(ADA, 'pages')).toEqual({ ok: false, code: 'has_it' });
    // Once used, an offer is gone.
    expect(r.app.give(ADA, offer.id, ['fetch'])).toEqual({ ok: false, code: 'no_offer' });
  });

  it('a second bot gets the same tools with no second sign-in, and the first keeps them', async () => {
    const r = await rig();
    r.app.give(ADA, (await r.offered()).id, ['search']);
    const offer = await r.offered(BEN);
    expect(offer).toMatchObject({ fixed: true, tools: [{ name: 'search' }], alsoFor: [ADA] });
    expect(r.asked).toHaveLength(1);
    expect(r.app.give(BEN, offer.id, ['delete_page'])).toMatchObject({ ok: true, tools: 1 });
    expect(r.store.list()).toMatchObject([{ tools: { allowed: ['search'] }, scope: { botIds: [ADA, BEN] } }]);
  });

  it('gives only tools of that offer, to that bot, in time, and only while nothing changed', async () => {
    const r = await rig();
    const offer = await r.offered();
    for (const tools of [[], ['delete_page'], ['search', 'pages.list'], ['made-up']]) expect(r.app.give(ADA, offer.id, tools)).toEqual({ ok: false, code: 'bad_tools' });
    expect(r.app.give(BEN, offer.id, ['search'])).toEqual({ ok: false, code: 'no_offer' });
    const later = await r.offered();
    expect(r.app.give(ADA, offer.id, ['search'])).toEqual({ ok: false, code: 'no_offer' });
    r.tick(CONNECT_APP_LIMITS.OFFER_MS + 1);
    expect(r.app.give(ADA, later.id, ['search'])).toEqual({ ok: false, code: 'no_offer' });
    const third = await r.offered();
    r.oauth.disconnect(third.connectorId);
    expect(r.app.give(ADA, third.id, ['search'])).toEqual({ ok: false, code: 'changed' });
    const fourth = await r.offered();
    r.store.setEnabled(fourth.connectorId, false);
    expect(r.app.give(ADA, fourth.id, ['search'])).toEqual({ ok: false, code: 'changed' });
    expect(r.store.forBot(ADA)).toEqual([]);
  });

  it('leaves nothing behind when the owner cancels in the browser, and what was there stays', async () => {
    const r = await rig();
    r.setPerson('waits');
    const stop = async () => {
      const n = r.asked.length;
      const pending = r.app.connect(ADA, 'pages');
      await vi.waitFor(() => expect(r.asked).toHaveLength(n + 1), { timeout: 10_000 });
      expect(await r.app.connect(ADA, 'pages')).toEqual({ ok: false, code: 'busy' });
      r.app.cancel(ADA, 'pages');
      expect(await pending).toEqual({ ok: false, code: 'canceled' });
    };
    await stop();
    expect(r.store.list()).toEqual([]);
    r.own({});
    await stop();
    expect(r.store.list()).toMatchObject([{ name: 'mine' }]);
  });

  it.each([
    ['switched off', { enabled: false }],
    ['for every bot', { scope: { kind: 'all' } }],
    ['for their terminals, without tools yet', { terminalAccess: { mode: 'all', workspaceIds: [], paneIds: [], excludedWorkspaceIds: [], excludedPaneIds: [] } }],
    ['open to every tool', { tools: { mode: 'all', blocked: [] } }],
    ['with a header of its own for signing in', { remote: { url: '', headers: { Authorization: 'x' } } }],
  ] as Array<[string, Partial<Connector>]>)('leaves a connection the owner set up %s to them', async (_what, extra) => {
    const r = await rig();
    const c = r.own({ ...extra, ...(extra.remote ? { remote: { ...extra.remote, url: r.service.url } } : {}) });
    expect(await r.app.connect(ADA, 'pages')).toEqual({ ok: false, code: 'review' });
    expect(r.asked).toEqual([]);
    expect(r.store.get(c.id)).toEqual(c);
  });

  it('leaves one whose tools change things to the owner, since a task of a bot would be refused', async () => {
    const r = await rig();
    r.own({ tools: { mode: 'listed', allowed: ['search', 'send'] } });
    expect(await r.app.connect(ADA, 'pages')).toEqual({ ok: false, code: 'review' });
  });

  it('says why there is no offer', async () => {
    const r = await rig();
    expect(await r.app.connect(ADA, 'nowhere')).toEqual({ ok: false, code: 'unknown_app' });
    expect(await r.app.connect(ADA, 'mail')).toEqual({ ok: false, code: 'own_client' });
    r.setPlatform('win32');
    expect(await r.app.connect(ADA, 'pages')).toEqual({ ok: false, code: 'platform' });
    r.setPlatform('darwin');
    r.setMayUse(false);
    expect(await r.app.connect(ADA, 'pages')).toEqual({ ok: false, code: 'no_list' });
    r.setMayUse(true);
    r.s.setTools([{ name: 'send' }]);
    expect(await r.app.connect(ADA, 'pages')).toEqual({ ok: false, code: 'no_tools' });
    expect(r.store.forBot(ADA)).toEqual([]);
    // Signed in once; the later tries used that.
    expect(r.asked).toHaveLength(1);
  });

  it('signs in once more when the service takes the stored sign-in no more', async () => {
    const r = await rig();
    r.app.give(ADA, (await r.offered()).id, ['search']);
    r.s.setTakes('access-token-2');
    expect(await r.offered(BEN)).toMatchObject({ fixed: true, alsoFor: [ADA] });
    expect(r.asked).toHaveLength(2);
    // Not again and again.
    r.s.setTakes('none');
    expect(await r.app.connect(BEN, 'pages')).toEqual({ ok: false, code: 'no_list' });
    expect(r.asked).toHaveLength(3);
  });

  it('asks about addresses the catalog does not know before the browser opens', async () => {
    const r = await rig();
    r.service.signIn = { ...r.service.signIn!, tokenOrigin: 'https://tokens.example' };
    const pending = r.app.connect(ADA, 'pages');
    await vi.waitFor(() => expect(r.app.progress(ADA, 'pages')?.phase).toBe('confirm'), { timeout: 10_000 });
    expect(r.asked).toEqual([]);
    r.app.approve(ADA, 'pages', r.app.progress(ADA, 'pages')!.consent!.id);
    expect(await pending).toMatchObject({ ok: true });
    expect(r.app.progress(ADA, 'pages')).toBeNull();
  });

  it('canceled while the tools are read, makes no offer and ends nothing others use', async () => {
    const r = await rig();
    r.app.give(ADA, (await r.offered()).id, ['search']);
    const cancel = vi.spyOn(r.oauth, 'cancel');
    const pending = r.app.connect(BEN, 'pages');
    r.app.cancel(BEN, 'pages');
    expect(await pending).toEqual({ ok: false, code: 'canceled' });
    expect(cancel).not.toHaveBeenCalled();
    expect(r.oauth.hasRecord(r.store.list()[0].id)).toBe(true);
  });

  it('picks the connection the bot has, not another account beside it', async () => {
    const r = await rig();
    r.app.give(BEN, (await r.offered(BEN)).id, ['search']);
    r.own({ name: 'home', tools: { mode: 'listed', allowed: ['fetch'] }, scope: { kind: 'bots', botIds: [ADA] } });
    expect(await r.app.connect(ADA, 'pages')).toEqual({ ok: false, code: 'has_it' });
  });

  it('takes a picked tool beyond the first 64 for the reading one it is, and offers at most 64', async () => {
    const r = await rig();
    r.s.setTools([...Array.from({ length: 70 }, (_, i) => ({ name: `read-${i}`, annotations: { readOnlyHint: true } })), { name: 'send' }]);
    const offer = await r.offered();
    expect([offer.tools.length, offer.beyond, offer.leftOut]).toEqual([64, 6, 1]);
    r.own({ name: 'late', tools: { mode: 'listed', allowed: ['read-69'] }, scope: { kind: 'bots', botIds: [BEN] } });
    r.store.remove(offer.connectorId);
    expect(await r.offered()).toMatchObject({ fixed: true, tools: [{ name: 'read-69' }] });
  });

  it('says when the sign-in itself may change things', async () => {
    const r = await rig();
    expect(await r.offered()).not.toHaveProperty('mayChange');
    const all = await rig();
    delete (all.service as { readScopes?: unknown }).readScopes;
    expect(await all.offered()).toMatchObject({ mayChange: true });
    expect(all.asked).toEqual(['read write']);
  });
});
